#pragma once

#include "foo_foobaka_bridge/adapter.hpp"

#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace foobaka::bridge::component {

// SDK boundary only. No foobar service may be called from BridgeRuntime's IO
// thread. Complete the TODOs in the .cpp against the vendored SDK version.
class FoobarAdapter final : public IBridgeAdapter {
 public:
  FoobarAdapter();
  ~FoobarAdapter() override;

  void attach(IBridgeHost& host) override;
  void detach() noexcept override;
  void handle_request(RequestEnvelope request) override;

  // Registration adapters should translate foobar callbacks into these stable
  // protocol-facing methods. They are safe to call from the foobar main thread.
  void on_playback_state_changed(std::string_view playback_state_json);
  void on_track_changed(std::string_view track_json);
  void on_library_changed(std::string_view library_delta_json);
  void on_artwork_ready(
      std::string_view metadata_json, std::string_view transfer_id,
      std::span<const std::byte> image_bytes);

 private:
  struct SdkCallbacks;

  void dispatch_to_foobar_main(std::function<void()> operation);
  void handle_on_foobar_main(RequestEnvelope request);
  void handle_playback_request(const RequestEnvelope& request);
  void handle_library_request(const RequestEnvelope& request);
  void handle_playlist_request(const RequestEnvelope& request);
  void handle_queue_request(const RequestEnvelope& request);
  [[nodiscard]] IBridgeHost* host() const noexcept;

  mutable std::mutex mutex_;
  IBridgeHost* host_{nullptr};
  std::unique_ptr<SdkCallbacks> callbacks_;
  std::mutex snapshot_mutex_;
  std::string snapshot_id_;
  std::vector<std::string> snapshot_items_;
  std::uint64_t snapshot_counter_{0};
};

}  // namespace foobaka::bridge::component
