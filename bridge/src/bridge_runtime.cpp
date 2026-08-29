#include "foo_phoobarium_bridge/bridge_runtime.hpp"

#include "foo_phoobarium_bridge/envelope.hpp"
#include "foo_phoobarium_bridge/protocol.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstring>
#include <exception>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <thread>

namespace phoobarium::bridge {
namespace {

void append_u64_le(std::vector<std::byte> &output, std::uint64_t value) {
  for (unsigned shift = 0; shift < 64U; shift += 8U) {
    output.push_back(static_cast<std::byte>((value >> shift) & 0xFFU));
  }
}

void append_u16_le(std::vector<std::byte> &output, std::uint16_t value) {
  output.push_back(static_cast<std::byte>(value & 0xFFU));
  output.push_back(static_cast<std::byte>((value >> 8U) & 0xFFU));
}

void wait_before_reconnect(std::stop_token stop,
                           std::chrono::milliseconds delay) {
  constexpr auto quantum = std::chrono::milliseconds{50};
  while (!stop.stop_requested() && delay > std::chrono::milliseconds::zero()) {
    const auto current = std::min(delay, quantum);
    std::this_thread::sleep_for(current);
    delay -= current;
  }
}

void append_runtime_diagnostic(const std::filesystem::path &session_file,
                               std::string_view message) noexcept {
  try {
    constexpr std::uintmax_t kMaximumDiagnosticBytes = 256 * 1024;
    constexpr std::size_t kMaximumDiagnosticLine = 512;
    std::filesystem::create_directories(session_file.parent_path());
    const auto path = session_file.parent_path() / "bridge.log";
    std::error_code size_error;
    const auto current_size = std::filesystem::file_size(path, size_error);
    const auto mode = !size_error && current_size >= kMaximumDiagnosticBytes
                          ? std::ios::binary | std::ios::trunc
                          : std::ios::binary | std::ios::app;
    std::ofstream output(path, mode);
    std::string safe_line;
    safe_line.reserve(std::min(message.size(), kMaximumDiagnosticLine));
    for (const auto character : message) {
      if (safe_line.size() >= kMaximumDiagnosticLine) break;
      safe_line.push_back(character == '\r' || character == '\n' ? ' ' : character);
    }
    output << safe_line << '\n';
  } catch (...) {
  }
}

void reset_runtime_diagnostic(const std::filesystem::path &session_file) noexcept {
  try {
    std::filesystem::create_directories(session_file.parent_path());
    std::ofstream output(session_file.parent_path() / "bridge.log",
                         std::ios::binary | std::ios::trunc);
  } catch (...) {
  }
}

} // namespace

BridgeRuntime::BridgeRuntime(std::unique_ptr<ITransport> transport,
                             IBridgeAdapter &adapter,
                             BridgeRuntimeOptions options)
    : transport_(std::move(transport)), adapter_(adapter),
      options_(std::move(options)) {
  if (!transport_) {
    throw std::invalid_argument("BridgeRuntime requires a transport");
  }
  if (options_.session_file.empty()) {
    options_.session_file = default_session_file();
  }
  if (options_.capabilities.empty()) {
    options_.capabilities = {"player.read", "player.control", "library.read",
                             "library.events", "artwork.read"};
  }
}

BridgeRuntime::~BridgeRuntime() { stop(); }

void BridgeRuntime::start() {
  bool expected = false;
  if (!running_.compare_exchange_strong(expected, true)) {
    return;
  }
  sequence_.store(0);
  reset_runtime_diagnostic(options_.session_file);
  adapter_.attach(*this);
  try {
    io_thread_ = std::jthread([this](std::stop_token stop) { io_loop(stop); });
  } catch (...) {
    adapter_.detach();
    running_.store(false);
    throw;
  }
}

void BridgeRuntime::stop() noexcept {
  if (!running_.exchange(false)) {
    return;
  }
  connected_.store(false);
  if (io_thread_.joinable()) {
    io_thread_.request_stop();
  }
  transport_->close();
  if (io_thread_.joinable()) {
    io_thread_.join();
  }
  adapter_.detach();
}

SessionInfo BridgeRuntime::session() const {
  std::scoped_lock lock(state_mutex_);
  return session_;
}

void BridgeRuntime::respond(std::string_view request_id,
                            std::string_view result_json) {
  static_cast<void>(
      send_json(FrameKind::Response, make_response(request_id, result_json)));
}

void BridgeRuntime::fail(std::string_view request_id, ErrorCode code,
                         std::string_view message,
                         std::string_view details_json) {
  if (send_json(FrameKind::Error,
                make_error(request_id, code, message, details_json))) {
    append_runtime_diagnostic(options_.session_file, "error response sent");
  }
}

std::uint64_t BridgeRuntime::publish_event(std::string_view event,
                                           std::string_view data_json) {
  const auto sequence = next_sequence();
  static_cast<void>(
      send_json(FrameKind::Event, make_event(sequence, event, data_json)));
  return sequence;
}

void BridgeRuntime::publish_binary(std::uint64_t sequence,
                                   std::string_view transfer_id,
                                   std::span<const std::byte> bytes) {
  if (transfer_id.empty() || transfer_id.size() > 1024 ||
      transfer_id.size() > std::numeric_limits<std::uint16_t>::max()) {
    throw ProtocolError(ErrorCode::InvalidEnvelope,
                        "invalid binary transfer id");
  }
  if (bytes.size() + 10U + transfer_id.size() > kMaxPayloadBytes) {
    throw ProtocolError(ErrorCode::FrameTooLarge,
                        "binary payload exceeds 8 MiB");
  }

  Frame frame{FrameKind::Binary, {}};
  frame.payload.reserve(10U + transfer_id.size() + bytes.size());
  append_u64_le(frame.payload, sequence);
  append_u16_le(frame.payload, static_cast<std::uint16_t>(transfer_id.size()));
  for (const char value : transfer_id) {
    frame.payload.push_back(static_cast<std::byte>(value));
  }
  frame.payload.insert(frame.payload.end(), bytes.begin(), bytes.end());
  static_cast<void>(send_frame(frame));
}

void BridgeRuntime::io_loop(std::stop_token stop) {
  std::string last_error;
  bool session_reported = false;
  append_runtime_diagnostic(options_.session_file, "bridge runtime started");
  while (!stop.stop_requested()) {
    try {
      auto discovered = discover_session(options_.session_file);
      if (!session_reported) {
        append_runtime_diagnostic(options_.session_file,
                                  "session descriptor accepted");
        session_reported = true;
      }
      {
        std::scoped_lock lock(state_mutex_);
        session_ = discovered;
      }

      transport_->connect(discovered.endpoint, stop);
      if (stop.stop_requested()) {
        break;
      }
      connected_.store(true);
      append_runtime_diagnostic(options_.session_file, "named-pipe connected");
      if (!last_error.empty()) {
        append_runtime_diagnostic(options_.session_file,
                                  "named-pipe connection recovered");
        last_error.clear();
      }
      static_cast<void>(send_json(
          FrameKind::Hello,
          make_hello(discovered.token, options_.client_name,
                     discovered.backend_instance_id, options_.bridge_version,
                     options_.foobar_version, options_.architecture,
                     options_.capabilities)));
      append_runtime_diagnostic(options_.session_file, "HELLO sent");

      bool welcomed = false;
      StreamDecoder decoder;
      std::array<std::byte, 64U * 1024U> chunk{};
      while (!stop.stop_requested()) {
        const auto read = transport_->read_some(chunk, stop);
        if (read == 0) {
          break;
        }
        for (const auto &frame :
             decoder.push(std::span<const std::byte>(chunk.data(), read))) {
          handle_frame(frame, welcomed);
        }
      }
    } catch (const std::exception &error) {
      // Discovery may not exist while the desktop app is down, and named-pipe
      // disconnects are expected. Keep one line per distinct failure so a
      // broken deployment can be diagnosed without flooding the user's disk.
      if (last_error != error.what()) {
        last_error = error.what();
        append_runtime_diagnostic(options_.session_file,
                                  "bridge connection attempt failed");
      }
    }

    connected_.store(false);
    transport_->close();
    wait_before_reconnect(stop, options_.reconnect_delay);
  }
  connected_.store(false);
  transport_->close();
}

void BridgeRuntime::handle_frame(const Frame &frame, bool &welcomed) {
  const auto json = frame.payload_as_string();
  if (!welcomed) {
    if (frame.kind != FrameKind::Welcome) {
      static_cast<void>(
          send_json(FrameKind::Error,
                    make_error(std::nullopt, ErrorCode::HandshakeRequired,
                               "WELCOME must be the first server frame")));
      throw ProtocolError(ErrorCode::HandshakeRequired,
                          "WELCOME was not received");
    }
    validate_welcome(json);
    welcomed = true;
    append_runtime_diagnostic(options_.session_file, "WELCOME accepted");
    return;
  }

  switch (frame.kind) {
  case FrameKind::Request: {
    auto request = parse_request(json);
    adapter_.handle_request(std::move(request));
  }
    return;
  case FrameKind::Ping:
    static_cast<void>(send_json(
        FrameKind::Pong, make_pong(next_sequence(), parse_ping_id(json))));
    return;
  case FrameKind::Error:
    // The desktop may reject an individual bridge message. Component-side
    // logging/telemetry hooks can be added by the SDK adapter.
    return;
  case FrameKind::Binary:
    fail("", ErrorCode::UnsupportedKind,
         "desktop-to-bridge binary frames are not supported");
    return;
  case FrameKind::Hello:
  case FrameKind::Welcome:
  case FrameKind::Response:
  case FrameKind::Event:
  case FrameKind::Pong:
    static_cast<void>(send_json(
        FrameKind::Error, make_error(std::nullopt, ErrorCode::UnsupportedKind,
                                     "unexpected server frame kind")));
    return;
  }
}

bool BridgeRuntime::send_json(FrameKind kind, std::string_view json) {
  Frame frame{kind, {}};
  frame.payload.resize(json.size());
  std::memcpy(frame.payload.data(), json.data(), json.size());
  return send_frame(frame);
}

bool BridgeRuntime::send_frame(const Frame &frame) {
  if (!connected_.load()) {
    append_runtime_diagnostic(options_.session_file,
                              "frame skipped: transport is disconnected");
    return false;
  }
  try {
    auto packet = FrameCodec::encode(frame);
    std::scoped_lock lock(write_mutex_);
    if (connected_.load()) {
      transport_->write_all(packet);
    } else {
      append_runtime_diagnostic(
          options_.session_file,
          "frame skipped after write lock: transport is disconnected");
      return false;
    }
    return true;
  } catch (const std::exception &) {
    append_runtime_diagnostic(options_.session_file, "frame write failed");
    connected_.store(false);
    transport_->close();
    return false;
  }
}

std::uint64_t BridgeRuntime::next_sequence() noexcept {
  return sequence_.fetch_add(1) + 1;
}

} // namespace phoobarium::bridge
