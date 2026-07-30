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

DECLARE_COMPONENT_VERSION(
    "Foobaka Bridge", "0.1.0",
    "Local named-pipe bridge for the Foobaka desktop application.");

VALIDATE_COMPONENT_FILENAME("foo_foobaka_bridge.dll");

namespace {

class FoobakaBridgeLifecycle : public initquit {
 public:
  void on_init() override {
    foobaka::bridge::BridgeRuntimeOptions options;
    options.capabilities.push_back("bridge.core");
#if FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
    options.capabilities.push_back("player.read");
    options.capabilities.push_back("player.control");
#endif
#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
    options.capabilities.push_back("library.read");
    options.capabilities.push_back("library.events");
#endif
#if FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
    options.capabilities.push_back("playlist.read");
    options.capabilities.push_back("queue.read");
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
