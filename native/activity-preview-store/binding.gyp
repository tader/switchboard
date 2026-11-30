{"targets":[
  {"target_name":"preview_store","sources":["store.cc"],"libraries":["Advapi32.lib"],"defines":["NAPI_VERSION=8","NOMINMAX","WIN32_LEAN_AND_MEAN"],"msvs_settings":{"VCCLCompilerTool":{"ExceptionHandling":1,"AdditionalOptions":["/std:c++17"]}}},
  {"target_name":"retention_sweep","sources":["../retention-sweep/windows.cc"],"defines":["NAPI_VERSION=8","NOMINMAX","WIN32_LEAN_AND_MEAN","_WIN32_WINNT=0x0A00"],"msvs_settings":{"VCCLCompilerTool":{"ExceptionHandling":1,"AdditionalOptions":["/std:c++17"]}}}
]}
