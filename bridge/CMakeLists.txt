cmake_minimum_required(VERSION 3.24)

project(foo_foobaka_bridge
  VERSION 0.1.0
  DESCRIPTION "Foobaka foobar2000 bridge protocol and component"
  LANGUAGES CXX)

option(FOOBAKA_BUILD_TESTS "Build standalone protocol/transport tests" ON)
option(FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
  "Compile playback control and callback hooks in the SDK target" ON)
option(FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
  "Compile library snapshot and change callback hooks in the SDK target" ON)
option(FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
  "Compile playlist and playback queue read adapters in the SDK target" ON)
option(FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER
  "Compile the SDK-specific artwork adapter" ON)
option(FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER
  "Compile output, DSP, ReplayGain and playback-order settings" ON)
set(FOOBAR_SDK_DIR "" CACHE PATH
  "Path to an unpacked foobar2000 SDK. Enables the component target.")

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "foo_foobaka_bridge supports x64 builds only.")
endif()

add_library(foobaka_bridge_core STATIC
  src/bridge_runtime.cpp
  src/envelope.cpp
  src/named_pipe_transport.cpp
  src/protocol.cpp
  src/session.cpp)

target_include_directories(foobaka_bridge_core
  PUBLIC
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>")

target_compile_features(foobaka_bridge_core PUBLIC cxx_std_20)
target_compile_definitions(foobaka_bridge_core
  PRIVATE
    NOMINMAX
    WIN32_LEAN_AND_MEAN)

if(MSVC)
  target_compile_options(foobaka_bridge_core PRIVATE /W4 /permissive- /EHsc /utf-8)
else()
  target_compile_options(foobaka_bridge_core PRIVATE -Wall -Wextra -Wpedantic)
endif()

if(WIN32)
  target_link_libraries(foobaka_bridge_core PRIVATE bcrypt)
endif()

if(FOOBAKA_BUILD_TESTS)
  include(CTest)

  add_executable(foobaka_bridge_tests
    tests/test_main.cpp)
  target_link_libraries(foobaka_bridge_tests PRIVATE foobaka_bridge_core)
  target_compile_features(foobaka_bridge_tests PRIVATE cxx_std_20)

  if(MSVC)
    target_compile_options(foobaka_bridge_tests PRIVATE /W4 /permissive- /EHsc /utf-8)
  else()
    target_compile_options(foobaka_bridge_tests PRIVATE -Wall -Wextra -Wpedantic)
  endif()

  add_test(NAME foobaka_bridge_tests COMMAND foobaka_bridge_tests)
endif()

if(FOOBAR_SDK_DIR)
  cmake_path(ABSOLUTE_PATH FOOBAR_SDK_DIR NORMALIZE
    OUTPUT_VARIABLE FOOBAKA_FOOBAR_SDK_DIR)
  set(FOOBAKA_SDK_HEADER
    "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/SDK/foobar2000.h")

  if(NOT EXISTS "${FOOBAKA_SDK_HEADER}")
    message(FATAL_ERROR
      "FOOBAR_SDK_DIR does not contain foobar2000/SDK/foobar2000.h: "
      "${FOOBAKA_FOOBAR_SDK_DIR}")
  endif()

  if(NOT MSVC OR NOT CMAKE_VS_MSBUILD_COMMAND)
    message(FATAL_ERROR
      "The foobar2000 SDK component currently requires an MSVC Visual Studio generator.")
  endif()

  set(FOOBAKA_PFC_LIB
    "${FOOBAKA_FOOBAR_SDK_DIR}/pfc/x64/Release FB2K/pfc.lib")
  set(FOOBAKA_SDK_LIB
    "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/SDK/x64/Release/foobar2000_SDK.lib")
  set(FOOBAKA_COMPONENT_CLIENT_LIB
    "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/foobar2000_component_client/x64/Release/foobar2000_component_client.lib")
  set(FOOBAKA_SHARED_IMPORT_LIB
    "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/shared/shared-x64.lib")

  # The official SDK ships Visual Studio projects rather than CMake targets.
  # Build its three required static libraries as reproducible prerequisites.
  add_custom_command(
    OUTPUT
      "${FOOBAKA_PFC_LIB}"
      "${FOOBAKA_SDK_LIB}"
      "${FOOBAKA_COMPONENT_CLIENT_LIB}"
    COMMAND "${CMAKE_VS_MSBUILD_COMMAND}"
      "${FOOBAKA_FOOBAR_SDK_DIR}/pfc/pfc.vcxproj"
      /m /t:Build "/p:Configuration=Release FB2K" /p:Platform=x64 /v:minimal
    COMMAND "${CMAKE_VS_MSBUILD_COMMAND}"
      "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/SDK/foobar2000_SDK.vcxproj"
      /m /t:Build /p:Configuration=Release /p:Platform=x64 /v:minimal
    COMMAND "${CMAKE_VS_MSBUILD_COMMAND}"
      "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000/foobar2000_component_client/foobar2000_component_client.vcxproj"
      /m /t:Build /p:Configuration=Release /p:Platform=x64 /v:minimal
    COMMENT "Building official foobar2000 SDK support libraries"
    VERBATIM)
  add_custom_target(foobar2000_sdk_support
    DEPENDS
      "${FOOBAKA_PFC_LIB}"
      "${FOOBAKA_SDK_LIB}"
      "${FOOBAKA_COMPONENT_CLIENT_LIB}")

  add_library(foo_foobaka_bridge MODULE
    component/component_entry.cpp
    component/foobar_adapter.cpp)
  add_dependencies(foo_foobaka_bridge foobar2000_sdk_support)
  target_link_libraries(foo_foobaka_bridge
    PRIVATE
      foobaka_bridge_core
      "${FOOBAKA_PFC_LIB}"
      "${FOOBAKA_SDK_LIB}"
      "${FOOBAKA_COMPONENT_CLIENT_LIB}"
      "${FOOBAKA_SHARED_IMPORT_LIB}"
      winmm
      ole32)
  target_include_directories(foo_foobaka_bridge
    PRIVATE
      "${FOOBAKA_FOOBAR_SDK_DIR}"
      "${FOOBAKA_FOOBAR_SDK_DIR}/foobar2000"
      "${CMAKE_CURRENT_SOURCE_DIR}/component")
  target_compile_features(foo_foobaka_bridge PRIVATE cxx_std_20)
  target_compile_definitions(foo_foobaka_bridge
    PRIVATE
      FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER=$<BOOL:${FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER}>
      FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER=$<BOOL:${FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER}>
      FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER=$<BOOL:${FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER}>
      FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER=$<BOOL:${FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER}>
      FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER=$<BOOL:${FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER}>
      UNICODE
      _UNICODE
      NOMINMAX)
  set_target_properties(foo_foobaka_bridge PROPERTIES
    OUTPUT_NAME "foo_foobaka_bridge"
    PREFIX ""
    SUFFIX ".dll")

  if(MSVC)
    target_compile_options(foo_foobaka_bridge PRIVATE /W4 /permissive- /EHsc /utf-8)
  endif()

  message(STATUS
    "Enabled foo_foobaka_bridge against SDK: ${FOOBAKA_FOOBAR_SDK_DIR}")
endif()
