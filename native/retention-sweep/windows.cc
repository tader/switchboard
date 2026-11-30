// Windows implementation of the desktop sweep. Pin every ancestor, open
// entries without traversing reparse points, and delete through the open handle.
#include <node_api.h>
#include <windows.h>
#include <winioctl.h>
#include <cstdint>
#include <cstddef>
#include <cwctype>
#include <memory>
#include <string>
#include <vector>

namespace {
struct Failure { DWORD code; };
void check(BOOL ok) { if (!ok) throw Failure{GetLastError()}; }
void check(napi_status status) { if (status != napi_ok) throw Failure{ERROR_INVALID_PARAMETER}; }
bool missing(DWORD code) { return code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND; }
bool skipped(DWORD code) { return missing(code) || code == ERROR_NOT_SUPPORTED; }

struct Handle {
  HANDLE value;
  explicit Handle(const std::wstring& path, DWORD access)
    : value(CreateFileW(path.c_str(), access | FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr)) {
    if (value == INVALID_HANDLE_VALUE) throw Failure{GetLastError()};
  }
  ~Handle() { CloseHandle(value); }
  Handle(const Handle&) = delete;
};

BY_HANDLE_FILE_INFORMATION information(HANDLE handle) {
  BY_HANDLE_FILE_INFORMATION info{};
  check(GetFileInformationByHandle(handle, &info));
  return info;
}

std::wstring identity(DWORD volume, uint64_t file, uint64_t created) {
  return std::to_wstring(volume) + L":" + std::to_wstring(file) + L":" + std::to_wstring(created);
}
std::wstring identity(const BY_HANDLE_FILE_INFORMATION& info) {
  return identity(info.dwVolumeSerialNumber,
    (uint64_t(info.nFileIndexHigh) << 32) | info.nFileIndexLow,
    (uint64_t(info.ftCreationTime.dwHighDateTime) << 32) | info.ftCreationTime.dwLowDateTime);
}
bool directory(DWORD attributes) {
  return (attributes & FILE_ATTRIBUTE_DIRECTORY) && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT);
}
bool childName(const std::wstring& name) {
  return !name.empty() && name != L"." && name != L".." && name.find_first_of(L"\\/:") == std::wstring::npos;
}

struct Root {
  std::wstring path;
  std::vector<std::unique_ptr<Handle>> pinned;
  DWORD volume;
  std::wstring key;

  Root(const std::wstring& state, const std::wstring& folder, bool enumerate = true) {
    if (state.size() < 4 || !iswalpha(state[0]) || state[1] != L':' || state[2] != L'\\' ||
        GetDriveTypeW(state.substr(0, 3).c_str()) != DRIVE_FIXED)
      throw Failure{ERROR_NOT_SUPPORTED};
    if (folder != L"backups" && folder != L"releases") throw Failure{ERROR_INVALID_PARAMETER};
    const auto absolute = state + L"\\" + folder;
    for (size_t end = 3;;) {
      // Extended paths preserve literal names, including trailing dots or spaces
      // on inventory entries. Every ancestor is denied write and delete sharing.
      auto prefix = L"\\\\?\\" + absolute.substr(0, end);
      const bool last = end == absolute.size();
      pinned.push_back(std::make_unique<Handle>(prefix, last && enumerate ? FILE_LIST_DIRECTORY : 0));
      const auto info = information(pinned.back()->value);
      if (!directory(info.dwFileAttributes)) throw Failure{ERROR_NOT_SUPPORTED};
      if (end == 3) {
        volume = info.dwVolumeSerialNumber;
        wchar_t format[16];
        check(GetVolumeInformationByHandleW(pinned.back()->value, nullptr, 0, nullptr, nullptr, nullptr, format, 16));
        if (std::wstring(format) != L"NTFS") throw Failure{ERROR_NOT_SUPPORTED};
      }
      if (info.dwVolumeSerialNumber != volume) throw Failure{ERROR_NOT_SUPPORTED};
      if (last) { path = prefix; key = identity(info); return; }
      const size_t first = end == 3 ? 3 : end + 1;
      const auto next = absolute.find(L'\\', first);
      end = next == std::wstring::npos ? absolute.size() : next;
      if (!childName(absolute.substr(first, end - first))) throw Failure{ERROR_INVALID_PARAMETER};
    }
  }
  HANDLE handle() const { return pinned.back()->value; }
};

struct Entry { std::wstring name, key; };
std::vector<Entry> list(HANDLE handle, DWORD volume) {
  std::vector<Entry> entries;
  alignas(FILE_ID_BOTH_DIR_INFO) char buffer[65536];
  bool first = true;
  for (;;) {
    if (!GetFileInformationByHandleEx(handle, first ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo,
        buffer, sizeof(buffer))) {
      auto error = GetLastError();
      if (error == ERROR_NO_MORE_FILES) return entries;
      throw Failure{error};
    }
    first = false;
    auto member = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(buffer);
    for (;;) {
      std::wstring name(member->FileName, member->FileNameLength / sizeof(wchar_t));
      if (childName(name)) entries.push_back({name, identity(volume, member->FileId.QuadPart,
        member->CreationTime.QuadPart)});
      if (!member->NextEntryOffset) break;
      member = reinterpret_cast<FILE_ID_BOTH_DIR_INFO*>(reinterpret_cast<char*>(member) + member->NextEntryOffset);
    }
  }
}

void remove(const std::wstring& parent, const Entry& entry, DWORD volume) {
  const auto path = parent + L"\\" + entry.name;
  std::unique_ptr<Handle> handle;
  try {
    handle = std::make_unique<Handle>(path, DELETE | FILE_LIST_DIRECTORY);
  } catch (Failure error) {
    if (missing(error.code)) return;
    throw;
  }
  const auto info = information(handle->value);
  if (info.dwVolumeSerialNumber != volume || identity(info) != entry.key) throw Failure{ERROR_RETRY};
  if (directory(info.dwFileAttributes)) {
    DWORD failure = 0;
    for (const auto& child : list(handle->value, volume)) {
      try { remove(path, child, volume); }
      catch (Failure error) { failure = error.code; }
    }
    if (failure) throw Failure{failure};
  } else if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    // A junction is a removable leaf. A mounted volume stays attached.
    FILE_ATTRIBUTE_TAG_INFO tag{};
    check(GetFileInformationByHandleEx(handle->value, FileAttributeTagInfo, &tag, sizeof(tag)));
    if (tag.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT) {
      // Mount-point reparse data also encodes directory junctions. Only a
      // DOS drive path is known to be an ordinary junction.
      struct MountData {
        DWORD tag;
        WORD size, reserved, substituteOffset, substituteLength, printOffset, printLength;
        wchar_t names[1];
      };
      alignas(MountData) BYTE buffer[MAXIMUM_REPARSE_DATA_BUFFER_SIZE];
      DWORD bytes = 0;
      check(DeviceIoControl(handle->value, FSCTL_GET_REPARSE_POINT, nullptr, 0,
        buffer, sizeof(buffer), &bytes, nullptr));
      auto data = reinterpret_cast<const MountData*>(buffer);
      constexpr size_t header = offsetof(MountData, names);
      if (bytes < header || data->substituteOffset % sizeof(wchar_t) ||
          data->substituteLength % sizeof(wchar_t) ||
          header + data->substituteOffset + data->substituteLength > bytes) throw Failure{ERROR_INVALID_DATA};
      std::wstring target(data->names + data->substituteOffset / sizeof(wchar_t),
        data->substituteLength / sizeof(wchar_t));
      if (target.size() < 7 || target.compare(0, 4, L"\\??\\") || !iswalpha(target[4]) ||
          target[5] != L':' || target[6] != L'\\') throw Failure{ERROR_NOT_SUPPORTED};
    }
  }
  // FileDispositionInfoEx takes a DWORD with delete, POSIX, image-check and
  // ignore-readonly flags. It does not change attributes on hard-linked files.
  constexpr DWORD deleteFile = 1, posix = 2, checkImage = 4, ignoreReadonly = 16;
  DWORD disposition = deleteFile | posix | checkImage | ignoreReadonly;
  check(SetFileInformationByHandle(handle->value, FileDispositionInfoEx, &disposition, sizeof(disposition)));
}

std::vector<std::wstring> arguments(napi_env env, napi_callback_info info, size_t count) {
  napi_value args[5];
  size_t actual = count;
  check(napi_get_cb_info(env, info, &actual, args, nullptr, nullptr));
  if (actual != count) throw Failure{ERROR_INVALID_PARAMETER};
  std::vector<std::wstring> result;
  for (size_t i = 0; i < count; ++i) {
    size_t size;
    check(napi_get_value_string_utf16(env, args[i], nullptr, 0, &size));
    std::u16string value(size + 1, 0);
    check(napi_get_value_string_utf16(env, args[i], value.data(), size + 1, nullptr));
    if (!size || value.find(u'\0') != size) throw Failure{ERROR_INVALID_PARAMETER};
    result.emplace_back(reinterpret_cast<const wchar_t*>(value.data()), size);
  }
  return result;
}
napi_value string(napi_env env, const std::wstring& text) {
  napi_value value;
  check(napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(text.data()), text.size(), &value));
  return value;
}
template<class F> napi_value inventoryCall(napi_env env, F action) {
  try { return action(); }
  catch (Failure error) {
    if (skipped(error.code)) {
      napi_value none;
      napi_get_null(env, &none);
      return none;
    }
    napi_throw_error(env, nullptr, "Cannot inspect updater sweep directory");
  } catch (...) { napi_throw_error(env, nullptr, "Updater sweep failed"); }
  return nullptr;
}
napi_value rootIdentity(napi_env env, napi_callback_info info) {
  return inventoryCall(env, [&] {
    auto args = arguments(env, info, 2);
    return string(env, Root(args[0], args[1], false).key);
  });
}
napi_value childIdentity(napi_env env, napi_callback_info info) {
  return inventoryCall(env, [&] {
    auto args = arguments(env, info, 4);
    Root root(args[0], args[1], false);
    if (!childName(args[2]) || root.key != args[3]) throw Failure{ERROR_RETRY};
    Handle child(root.path + L"\\" + args[2], 0);
    return string(env, identity(information(child.value)));
  });
}
napi_value listChildren(napi_env env, napi_callback_info info) {
  return inventoryCall(env, [&] {
    auto args = arguments(env, info, 3);
    Root root(args[0], args[1]);
    napi_value result, entries, sensitive;
    if (root.key != args[2]) { check(napi_get_null(env, &result)); return result; }
    check(napi_create_object(env, &result));
    check(napi_create_array(env, &entries));
    check(napi_get_boolean(env, false, &sensitive));
    check(napi_set_named_property(env, result, "caseSensitive", sensitive));
    check(napi_set_named_property(env, result, "entries", entries));
    uint32_t index = 0;
    for (const auto& entry : list(root.handle(), root.volume)) {
      napi_value value;
      check(napi_create_object(env, &value));
      check(napi_set_named_property(env, value, "name", string(env, entry.name)));
      check(napi_set_named_property(env, value, "identity", string(env, entry.key)));
      check(napi_set_element(env, entries, index++, value));
    }
    return result;
  });
}
napi_value removeChild(napi_env env, napi_callback_info info) {
  DWORD error = 0;
  try {
    auto args = arguments(env, info, 5);
    Root root(args[0], args[1], false);
    if (!childName(args[2]) || root.key != args[3]) throw Failure{ERROR_RETRY};
    remove(root.path, {args[2], args[4]}, root.volume);
  } catch (Failure failure) { error = missing(failure.code) ? 0 : failure.code; }
  catch (...) { error = ERROR_GEN_FAILURE; }
  napi_value result;
  napi_create_uint32(env, error, &result);
  return result;
}
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    {"childIdentity",0,childIdentity,0,0,0,napi_default,0},
    {"rootIdentity",0,rootIdentity,0,0,0,napi_default,0},
    {"listChildren",0,listChildren,0,0,0,napi_default,0},
    {"removeChild",0,removeChild,0,0,0,napi_default,0}
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
