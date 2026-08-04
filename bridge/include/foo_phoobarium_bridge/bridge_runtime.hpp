#pragma once

#include "foo_phoobarium_bridge/adapter.hpp"
#include "foo_phoobarium_bridge/session.hpp"
#include "foo_phoobarium_bridge/transport.hpp"

#include <atomic>
#include <chrono>
#include <filesystem>
#include <memory>
#include <mutex>
#include <span>
#include <string>
#include <thread>
#include <vector>

namespace phoobarium::bridge {

struct BridgeRuntimeOptions {
  std::vector<std::string> capabilities;
  std::filesystem::path session_file;
  std::string client_name{"foo_phoobarium_bridge"};
  std::string bridge_version{"0.3.0"};
  std::string foobar_version{"unknown"};
  std::string architecture{"x64"};
  std::chrono::milliseconds reconnect_delay{500};
};

class BridgeRuntime final : public IBridgeHost {
public:
  BridgeRuntime(std::unique_ptr<ITransport> transport, IBridgeAdapter &adapter,
                BridgeRuntimeOptions options);
  ~BridgeRuntime() override;

  BridgeRuntime(const BridgeRuntime &) = delete;
  BridgeRuntime &operator=(const BridgeRuntime &) = delete;

  void start();
  void stop() noexcept;

  [[nodiscard]] bool running() const noexcept { return running_.load(); }
  [[nodiscard]] SessionInfo session() const;

  void respond(std::string_view request_id,
               std::string_view result_json) override;
  void fail(std::string_view request_id, ErrorCode code,
            std::string_view message,
            std::string_view details_json = "null") override;
  [[nodiscard]] std::uint64_t
  publish_event(std::string_view event, std::string_view data_json) override;
  void publish_binary(std::uint64_t sequence, std::string_view transfer_id,
                      std::span<const std::byte> bytes) override;

private:
  void io_loop(std::stop_token stop);
  void handle_frame(const Frame &frame, bool &welcomed);
  [[nodiscard]] bool send_json(FrameKind kind, std::string_view json);
  [[nodiscard]] bool send_frame(const Frame &frame);
  [[nodiscard]] std::uint64_t next_sequence() noexcept;

  std::unique_ptr<ITransport> transport_;
  IBridgeAdapter &adapter_;
  BridgeRuntimeOptions options_;
  mutable std::mutex state_mutex_;
  std::mutex write_mutex_;
  SessionInfo session_;
  std::filesystem::path session_file_;
  std::jthread io_thread_;
  std::atomic_bool running_{false};
  std::atomic_bool connected_{false};
  std::atomic_uint64_t sequence_{0};
};

} // namespace phoobarium::bridge
