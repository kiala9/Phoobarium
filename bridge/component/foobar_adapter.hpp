#pragma once

#include "foo_phoobarium_bridge/adapter.hpp"

#include <functional>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace phoobarium::bridge::component {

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
  struct QueueReplaceStage;

  void dispatch_to_foobar_main(std::function<void()> operation);
  void handle_on_foobar_main(RequestEnvelope request);
  void handle_playback_request(const RequestEnvelope& request);
  void handle_library_request(const RequestEnvelope& request);
  void handle_media_request(const RequestEnvelope& request);
  void handle_artwork_request(const RequestEnvelope& request);
  void handle_host_request(const RequestEnvelope& request);
  void handle_playlist_request(const RequestEnvelope& request);
  void handle_queue_request(const RequestEnvelope& request);
  void handle_audio_request(const RequestEnvelope& request);
  void enqueue_artwork_job(std::function<void()> job);
  void drain_artwork_jobs();
  [[nodiscard]] std::string audio_settings_json() const;
  void on_audio_settings_changed(std::string_view source);
  [[nodiscard]] IBridgeHost* host() const noexcept;

  mutable std::mutex mutex_;
  IBridgeHost* host_{nullptr};
  std::unique_ptr<SdkCallbacks> callbacks_;
  std::mutex snapshot_mutex_;
  std::string snapshot_id_;
  std::vector<std::string> snapshot_items_;
  std::uint64_t snapshot_counter_{0};
  std::uint64_t playback_queue_revision_{0};
  std::uint64_t queue_transaction_counter_{0};
  std::unique_ptr<QueueReplaceStage> queue_replace_stage_;
  std::uint64_t audio_settings_revision_{1};
  bool suppress_audio_events_{false};
  std::mutex artwork_jobs_mutex_;
  std::deque<std::function<void()>> artwork_jobs_;
  bool artwork_worker_running_{false};
};

}  // namespace phoobarium::bridge::component
