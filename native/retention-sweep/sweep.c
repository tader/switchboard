#define _DARWIN_C_SOURCE
#include <node_api.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

static int same_mount(int parent, int child) {
    struct statfs from, to;
    if (fstatfs(parent, &from) < 0 || fstatfs(child, &to) < 0) return -1;
    return memcmp(&from.f_fsid, &to.f_fsid, sizeof from.f_fsid) == 0 &&
        strcmp(from.f_mntonname, to.f_mntonname) == 0;
}

static void identity(const struct stat *st, char result[128]) {
    snprintf(result, 128, "%jd:%ju:%jd:%ld", (intmax_t)st->st_dev, (uintmax_t)st->st_ino,
        (intmax_t)st->st_birthtimespec.tv_sec, st->st_birthtimespec.tv_nsec);
}

static int matches(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
        a->st_birthtimespec.tv_sec == b->st_birthtimespec.tv_sec &&
        a->st_birthtimespec.tv_nsec == b->st_birthtimespec.tv_nsec;
}

// All names below come from the pinned directory or a validated direct child.
static int remove_entry(int parent, const char *name, const struct stat *expected) {
    struct stat before, after;
    if (fstatat(parent, name, &before, AT_SYMLINK_NOFOLLOW) < 0) return errno == ENOENT ? 0 : errno;
    if (!matches(&before, expected)) return ESTALE;
    if (S_ISDIR(before.st_mode)) {
        int child = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (child < 0) return errno;
        if (fstat(child, &after) < 0 || !matches(&after, &before) || same_mount(parent, child) != 1) {
            close(child);
            return EXDEV;
        }
        DIR *dir = fdopendir(child);
        if (!dir) { int error = errno; close(child); return error; }
        int error = 0;
        for (;;) {
            errno = 0;
            struct dirent *member = readdir(dir);
            if (!member) { if (!error) error = errno; break; }
            if (strcmp(member->d_name, ".") == 0 || strcmp(member->d_name, "..") == 0) continue;
            struct stat member_info;
            if (fstatat(child, member->d_name, &member_info, AT_SYMLINK_NOFOLLOW) == 0) {
                int failure = remove_entry(child, member->d_name, &member_info);
                if (failure) error = failure;
            } else if (errno != ENOENT) {
                error = errno;
            }
        }
        closedir(dir);
        if (error) return error;
    }
    if (fstatat(parent, name, &after, AT_SYMLINK_NOFOLLOW) < 0) return errno == ENOENT ? 0 : errno;
    if (!matches(&before, &after)) return ESTALE;
    return unlinkat(parent, name, S_ISDIR(before.st_mode) ? AT_REMOVEDIR : 0) < 0 && errno != ENOENT ? errno : 0;
}

static int sweep(const char *state, const char *kind, const char *name,
                 const char *root_id, const char *child_id) {
    int parent = open(state, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (parent < 0) return errno;
    int root = openat(parent, kind, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int error = errno;
    if (root < 0) { close(parent); return error == ENOENT ? 0 : error; }
    struct stat root_info, child;
    char actual[128];
    error = 0;
    if (fstat(root, &root_info) < 0) error = errno;
    else if (same_mount(parent, root) != 1) error = EXDEV;
    else {
        identity(&root_info, actual);
        if (strcmp(actual, root_id) != 0) error = ESTALE;
        else if (fstatat(root, name, &child, AT_SYMLINK_NOFOLLOW) == 0) {
            identity(&child, actual);
            error = strcmp(actual, child_id) == 0 ? remove_entry(root, name, &child) : ESTALE;
        } else if (errno != ENOENT) error = errno;
    }
    close(root);
    close(parent);
    return error;
}

static napi_value remove_child(napi_env env, napi_callback_info info) {
    size_t count = 5;
    napi_value args[5], result;
    char values[5][1024];
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 5) goto invalid;
    for (size_t i = 0; i < count; i++) {
        size_t bytes;
        if (napi_get_value_string_utf8(env, args[i], NULL, 0, &bytes) != napi_ok ||
            bytes == 0 || bytes >= sizeof values[i] ||
            napi_get_value_string_utf8(env, args[i], values[i], sizeof values[i], NULL) != napi_ok ||
            strlen(values[i]) != bytes) goto invalid;
    }
    if (values[0][0] != '/' || (strcmp(values[1], "backups") && strcmp(values[1], "releases")) ||
        strchr(values[2], '/') || !strcmp(values[2], ".") || !strcmp(values[2], "..")) goto invalid;
    napi_create_int32(env, sweep(values[0], values[1], values[2], values[3], values[4]), &result);
    return result;
invalid:
    napi_throw_type_error(env, NULL, "Invalid retention sweep arguments");
    return NULL;
}

static napi_value list_children(napi_env env, napi_callback_info info) {
    size_t count = 3;
    napi_value args[3], result, entries, value;
    char values[3][1024];
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3) goto invalid;
    for (size_t i = 0; i < count; i++) {
        size_t bytes;
        if (napi_get_value_string_utf8(env, args[i], NULL, 0, &bytes) != napi_ok ||
            bytes == 0 || bytes >= sizeof values[i] ||
            napi_get_value_string_utf8(env, args[i], values[i], sizeof values[i], NULL) != napi_ok ||
            strlen(values[i]) != bytes) goto invalid;
    }
    if (values[0][0] != '/' || (strcmp(values[1], "backups") && strcmp(values[1], "releases"))) goto invalid;
    int parent = open(values[0], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (parent < 0) goto failure;
    int root = openat(parent, values[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    int open_error = errno;
    struct stat root_info;
    char actual[128];
    if (root < 0) {
        close(parent);
        if (open_error == ENOENT || open_error == ENOTDIR || open_error == ELOOP) goto skipped;
        goto failure;
    }
    int mount = same_mount(parent, root);
    close(parent);
    if (mount < 0 || fstat(root, &root_info) < 0) {
        close(root);
        goto failure;
    }
    identity(&root_info, actual);
    if (!mount || strcmp(actual, values[2]) != 0) {
        close(root);
        goto skipped;
    }
    long sensitive = fpathconf(root, _PC_CASE_SENSITIVE);
    if (sensitive < 0) { close(root); goto failure; }
    DIR *stream = fdopendir(root);
    if (!stream) { close(root); goto failure; }
    napi_create_object(env, &result);
    napi_create_array(env, &entries);
    napi_get_boolean(env, sensitive != 0, &value);
    napi_set_named_property(env, result, "caseSensitive", value);
    napi_set_named_property(env, result, "entries", entries);
    uint32_t index = 0;
    for (;;) {
        errno = 0;
        struct dirent *member = readdir(stream);
        if (!member) {
            int error = errno;
            closedir(stream);
            if (error) goto failure;
            return result;
        }
        if (!strcmp(member->d_name, ".") || !strcmp(member->d_name, "..")) continue;
        struct stat child;
        if (fstatat(root, member->d_name, &child, AT_SYMLINK_NOFOLLOW) < 0) {
            if (errno == ENOENT) continue;
            closedir(stream);
            goto failure;
        }
        napi_value entry;
        identity(&child, actual);
        napi_create_object(env, &entry);
        napi_create_string_utf8(env, member->d_name, member->d_namlen, &value);
        napi_set_named_property(env, entry, "name", value);
        napi_create_string_utf8(env, actual, NAPI_AUTO_LENGTH, &value);
        napi_set_named_property(env, entry, "identity", value);
        napi_set_element(env, entries, index++, entry);
    }
skipped:
    napi_get_null(env, &result);
    return result;
invalid:
    napi_throw_type_error(env, NULL, "Invalid retention inventory arguments");
    return NULL;
failure:
    napi_throw_error(env, NULL, "Could not enumerate updater root");
    return NULL;
}

NAPI_MODULE_INIT() {
    napi_value callback;
    napi_create_function(env, "removeChild", NAPI_AUTO_LENGTH, remove_child, NULL, &callback);
    napi_set_named_property(env, exports, "removeChild", callback);
    napi_create_function(env, "listChildren", NAPI_AUTO_LENGTH, list_children, NULL, &callback);
    napi_set_named_property(env, exports, "listChildren", callback);
    return exports;
}
