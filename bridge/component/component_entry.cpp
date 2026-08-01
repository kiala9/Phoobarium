#include "foobar_adapter.hpp"

#include "foo_foobaka_bridge/bridge_runtime.hpp"
#include "foo_foobaka_bridge/transport.hpp"

#include <winsock2.h>
#include <windows.h>
#include <mmsystem.h>
#include <objidl.h>

#include <foobar2000/SDK/foobar2000.h>

#include <memory>
#include <utility>

#ifndef FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER
#define FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER 0
#endif

DECLARE_COMPONENT_VERSION(
    "Foobaka Bridge", "0.4.2",
    "Local named-pipe bridge for the Foobaka desktop application.");

VALIDATE_COMPONENT_FILENAME("foo_foobaka_bridge.dll");

namespace {

class FoobakaBridgeLifecycle : public initquit {
 public:
  void on_init() override {
    foobaka::bridge::BridgeRuntimeOptions options;
    options.capabilities.push_back("bridge.core");
    options.capabilities.push_back("bridge.v2");
    options.capabilities.push_back("host.lifecycle");
    options.bridge_version = "0.4.2";
    options.foobar_version = core_version_info::g_get_version_string();
#if defined(_M_X64)
    options.architecture = "x64";
#elif defined(_M_IX86)
    options.architecture = "x86";
#elif defined(_M_ARM64)
    options.architecture = "arm64";
#else
    options.architecture = "unknown";
#endif
#if FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
    options.capabilities.push_back("player.read");
    options.capabilities.push_back("player.control");
    options.capabilities.push_back("player.queue");
    options.capabilities.push_back("player.queue.chunked");
    options.capabilities.push_back("player.queue.current-preserving-replace");
    options.capabilities.push_back("player.playback-order");
#endif
#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
    options.capabilities.push_back("library.read");
    options.capabilities.push_back("library.events");
    options.capabilities.push_back("library.roots");
    options.capabilities.push_back("media.inspect");
#endif
#if FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
    options.capabilities.push_back("playlist.read");
    options.capabilities.push_back("queue.read");
#endif
#if FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER
    options.capabilities.push_back("artwork.read");
#endif
#if FOOBAKA_SDK_ENABLE_AUDIO_ADAPTER
    options.capabilities.push_back("audio.read");
    options.capabilities.push_back("audio.write");
    options.capabilities.push_back("audio.settings.read");
    options.capabilities.push_back("audio.settings.write");
    options.capabilities.push_back("audio.output");
    options.capabilities.push_back("audio.dsp");
    options.capabilities.push_back("audio.replaygain");
    options.capabilities.push_back("audio.replayGain");
    options.capabilities.push_back("audio.playbackOrder");
    options.capabilities.push_back("audio.playback");
    options.capabilities.push_back("audio.spectrum");
    options.capabilities.push_back("host.openPreferences");
#endif
    runtime_ = std::make_unique<foobaka::bridge::BridgeRuntime>(
        foobaka::bridge::make_named_pipe_client_transport(), adapter_,
        std::move(options));
    runtime_->start();
  }

  void on_quit() override {
    if (runtime_) {
      runtime_->stop();
      runtime_.reset();
    }
  }

 private:
  foobaka::bridge::component::FoobarAdapter adapter_;
  std::unique_ptr<foobaka::bridge::BridgeRuntime> runtime_;
};

initquit_factory_t<FoobakaBridgeLifecycle> g_foobaka_bridge_lifecycle;

}  // namespace
