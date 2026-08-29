#include "foo_phoobarium_bridge/adapter.hpp"
#include "foo_phoobarium_bridge/bridge_runtime.hpp"
#include "foo_phoobarium_bridge/envelope.hpp"
#include "foo_phoobarium_bridge/protocol.hpp"
#include "foo_phoobarium_bridge/session.hpp"
#include "foo_phoobarium_bridge/transport.hpp"

#include <array>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iostream>
#include <iterator>
#include <mutex>
#include <span>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using phoobarium::bridge::BridgeRuntime;
using phoobarium::bridge::BridgeRuntimeOptions;
using phoobarium::bridge::ErrorCode;
using phoobarium::bridge::Frame;
using phoobarium::bridge::FrameCodec;
using phoobarium::bridge::FrameKind;
using phoobarium::bridge::IBridgeAdapter;
using phoobarium::bridge::IBridgeHost;
using phoobarium::bridge::ITransport;
using phoobarium::bridge::ProtocolError;
using phoobarium::bridge::RequestEnvelope;
using phoobarium::bridge::StreamDecoder;

int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      std::cerr << __FILE__ << ':' << __LINE__ << ": CHECK failed: "          \
                << #condition << '\n';                                         \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

template <typename Function>
void check_protocol_error(ErrorCode expected, Function&& function) {
  try {
    function();
    CHECK(false);
  } catch (const ProtocolError& error) {
    CHECK(error.code() == expected);
  }
}

std::vector<std::byte> bytes(std::string_view text) {
  std::vector<std::byte> output(text.size());
  for (std::size_t index = 0; index < text.size(); ++index) {
    output[index] = static_cast<std::byte>(text[index]);
  }
  return output;
}

void test_wire_contract() {
  Frame hello{FrameKind::Hello, bytes("{}")};
  const auto encoded = FrameCodec::encode(hello);
  CHECK(encoded.size() == 7);
  CHECK(encoded[0] == std::byte{0x02});
  CHECK(encoded[1] == std::byte{0x00});
  CHECK(encoded[2] == std::byte{0x00});
  CHECK(encoded[3] == std::byte{0x00});
  CHECK(encoded[4] == std::byte{0x01});
  CHECK(encoded[5] == std::byte{'{'});
  CHECK(encoded[6] == std::byte{'}'});

  const auto decoded = FrameCodec::decode_packet(encoded);
  CHECK(decoded.kind == FrameKind::Hello);
  CHECK(decoded.payload_as_string() == "{}");

  CHECK(static_cast<std::uint8_t>(FrameKind::Welcome) == 0x02);
  CHECK(static_cast<std::uint8_t>(FrameKind::Request) == 0x10);
  CHECK(static_cast<std::uint8_t>(FrameKind::Response) == 0x11);
  CHECK(static_cast<std::uint8_t>(FrameKind::Event) == 0x12);
  CHECK(static_cast<std::uint8_t>(FrameKind::Ping) == 0x20);
  CHECK(static_cast<std::uint8_t>(FrameKind::Pong) == 0x21);
  CHECK(static_cast<std::uint8_t>(FrameKind::Binary) == 0x30);
  CHECK(static_cast<std::uint8_t>(FrameKind::Error) == 0xFF);
}

void test_limits_and_streaming() {
  Frame maximum{
      FrameKind::Binary,
      std::vector<std::byte>(phoobarium::bridge::kMaxPayloadBytes)};
  const auto packet = FrameCodec::encode(maximum);
  CHECK(packet.size() ==
        phoobarium::bridge::kFrameHeaderBytes +
            phoobarium::bridge::kMaxPayloadBytes);

  maximum.payload.push_back(std::byte{});
  check_protocol_error(
      ErrorCode::FrameTooLarge,
      [&] { static_cast<void>(FrameCodec::encode(maximum)); });

  const auto first =
      FrameCodec::encode(Frame{FrameKind::Ping, bytes(R"({"id":"a"})")});
  const auto second =
      FrameCodec::encode(Frame{FrameKind::Pong, bytes(R"({"id":"a"})")});
  std::vector<std::byte> joined(first);
  joined.insert(joined.end(), second.begin(), second.end());

  StreamDecoder decoder;
  CHECK(decoder.push(std::span<const std::byte>(joined.data(), 3)).empty());
  const auto frames = decoder.push(
      std::span<const std::byte>(joined.data() + 3, joined.size() - 3));
  CHECK(frames.size() == 2);
  CHECK(frames[0].kind == FrameKind::Ping);
  CHECK(frames[1].kind == FrameKind::Pong);
  CHECK(decoder.buffered_bytes() == 0);

  std::array<std::byte, 5> oversized{
      std::byte{0x01}, std::byte{0x00}, std::byte{0x80}, std::byte{0x00},
      std::byte{0x30}};
  check_protocol_error(
      ErrorCode::FrameTooLarge,
      [&] { static_cast<void>(decoder.push(oversized)); });
}

void test_envelopes() {
  const std::vector<std::string> capabilities{
      "player.read", "player.queue.chunked", "player.playback-order",
      "artwork.read"};
  const auto hello =
      phoobarium::bridge::make_hello("0123456789abcdef0123456789abcdef",
                                  "unit-test", "backend-unit-test", "0.4.0",
                                  "2.25.10", "x64", capabilities);
  const auto parsed_hello = phoobarium::bridge::parse_handshake(hello);
  CHECK(parsed_hello.protocol == 2);
  CHECK(parsed_hello.client == "unit-test");
  CHECK(parsed_hello.backend_instance_id == "backend-unit-test");
  CHECK(parsed_hello.bridge_version == "0.4.0");
  CHECK(parsed_hello.capabilities.size() == 4);
  CHECK(parsed_hello.capabilities[1] == "player.queue.chunked");
  CHECK(parsed_hello.capabilities[2] == "player.playback-order");

  const auto request = phoobarium::bridge::parse_request(
      R"({"v":2,"type":"request","id":"r-1","method":"player.getState","params":{"verbose":true,"fields":["track",{"timing":true}]}})");
  CHECK(request.id == "r-1");
  CHECK(request.method == "player.getState");
  CHECK(request.params_json ==
        R"({"verbose":true,"fields":["track",{"timing":true}]})");

  const auto begin_queue = phoobarium::bridge::parse_request(
      R"({"v":2,"type":"request","id":"queue-begin","method":"player.beginQueueReplace","params":{"baseRevision":7,"total":1200}})");
  CHECK(begin_queue.method == "player.beginQueueReplace");
  CHECK(begin_queue.params_json == R"({"baseRevision":7,"total":1200})");

  const auto append_chunk = phoobarium::bridge::parse_request(
      R"({"v":2,"type":"request","id":"queue-append","method":"player.appendQueueChunk","params":{"transactionId":"queue-1","paths":["C:\\Music\\one.flac"],"subsongs":[0]}})");
  CHECK(append_chunk.method == "player.appendQueueChunk");
  CHECK(append_chunk.params_json ==
        R"({"transactionId":"queue-1","paths":["C:\\Music\\one.flac"],"subsongs":[0]})");

  const auto event =
      phoobarium::bridge::make_event(
          42, "player.changed", R"({"state":"play"})");
  CHECK(event.find(R"("seq":42)") != std::string::npos);
  CHECK(event.find(R"("type":"event")") != std::string::npos);

  const auto error = phoobarium::bridge::make_error(
      "r-2", ErrorCode::UnknownMethod, "no such method");
  CHECK(error.find(R"("code":"UNSUPPORTED")") != std::string::npos);

  struct ErrorCodeCase {
    ErrorCode code;
    std::string_view wire_name;
  };
  constexpr std::array error_codes{
      ErrorCodeCase{ErrorCode::Busy, "NOT_READY"},
      ErrorCodeCase{ErrorCode::StateConflict, "STATE_CONFLICT"},
      ErrorCodeCase{ErrorCode::NotFound, "NOT_FOUND"},
      ErrorCodeCase{ErrorCode::InvalidParams, "INVALID_ARGUMENT"},
      ErrorCodeCase{ErrorCode::UnknownMethod, "UNSUPPORTED"},
      ErrorCodeCase{ErrorCode::UnsupportedVersion, "VERSION_MISMATCH"},
      ErrorCodeCase{ErrorCode::InternalError, "INTERNAL"},
      ErrorCodeCase{ErrorCode::AuthenticationFailed, "AUTH_FAILED"},
      ErrorCodeCase{ErrorCode::FrameTooLarge, "FRAME_TOO_LARGE"},
      ErrorCodeCase{ErrorCode::InvalidFrame, "PROTOCOL_ERROR"},
      ErrorCodeCase{ErrorCode::ShuttingDown, "SHUTTING_DOWN"},
  };
  for (const auto& [code, wire_name] : error_codes) {
    CHECK(std::string_view(phoobarium::bridge::error_code_name(code)) == wire_name);
  }

  CHECK(phoobarium::bridge::constant_time_equal("same", "same"));
  CHECK(!phoobarium::bridge::constant_time_equal("same", "different"));
}

class TemporaryDirectory {
 public:
  TemporaryDirectory() {
    path_ = std::filesystem::temp_directory_path() /
            ("phoobarium-bridge-test-" +
             std::to_string(
                 std::chrono::steady_clock::now().time_since_epoch().count()));
    std::filesystem::create_directories(path_);
  }
  ~TemporaryDirectory() {
    std::error_code ignored;
    std::filesystem::remove_all(path_, ignored);
  }
  [[nodiscard]] const std::filesystem::path& path() const noexcept {
    return path_;
  }

 private:
  std::filesystem::path path_;
};

std::filesystem::path write_session_file(
    const std::filesystem::path& directory, std::string_view pipe_name) {
  const auto path = directory / "session.json";
  std::ofstream output(path, std::ios::binary);
  output << R"({"protocolVersion":2,"pipeName":")"
         << phoobarium::bridge::escape_json_string(pipe_name)
         << R"(","token":"0123456789abcdef0123456789abcdef","pid":1234,"appVersion":"0.1.0","backendInstanceId":"backend-unit-test","mode":"managed","createdAt":"2026-07-30T00:00:00Z","expiresAt":"2026-07-30T12:00:00Z"})";
  output.close();
  return path;
}

void test_session_discovery() {
  TemporaryDirectory temporary;
  const auto session_path = write_session_file(
      temporary.path(), R"(\\.\pipe\phoobarium-next-unit-test)");
  const auto session = phoobarium::bridge::discover_session(session_path);
  CHECK(session.protocol_version == 2);
  CHECK(session.process_id == 1234);
  CHECK(session.endpoint == R"(\\.\pipe\phoobarium-next-unit-test)");
  CHECK(session.app_version == "0.1.0");
  CHECK(session.backend_instance_id == "backend-unit-test");

  write_session_file(temporary.path(), R"(\\.\pipe\untrusted)");
  check_protocol_error(
      ErrorCode::InvalidEnvelope,
      [&] {
        static_cast<void>(
            phoobarium::bridge::discover_session(session_path));
      });
}

class ScriptedTransport final : public ITransport {
 public:
  void connect(std::string endpoint, std::stop_token stop) override {
    std::scoped_lock lock(mutex_);
    if (stop.stop_requested()) {
      throw phoobarium::bridge::TransportError("cancelled");
    }
    endpoint_ = std::move(endpoint);
    connected_ = true;
    closed_ = false;
    condition_.notify_all();
  }

  std::size_t read_some(
      std::span<std::byte> destination, std::stop_token stop) override {
    std::unique_lock lock(mutex_);
    condition_.wait_for(lock, 25ms, [&] {
      return !incoming_.empty() || closed_ || stop.stop_requested();
    });
    if (incoming_.empty()) {
      return 0;
    }
    auto& front = incoming_.front();
    const auto count = std::min(destination.size(), front.size());
    std::copy_n(front.begin(), count, destination.begin());
    front.erase(front.begin(), front.begin() + count);
    if (front.empty()) {
      incoming_.pop_front();
    }
    return count;
  }

  void write_all(std::span<const std::byte> source) override {
    std::scoped_lock lock(mutex_);
    writes_.emplace_back(source.begin(), source.end());
    condition_.notify_all();
  }

  void close() noexcept override {
    std::scoped_lock lock(mutex_);
    closed_ = true;
    connected_ = false;
    condition_.notify_all();
  }

  void push(Frame frame) {
    std::scoped_lock lock(mutex_);
    incoming_.push_back(FrameCodec::encode(frame));
    condition_.notify_all();
  }

  bool wait_for_writes(std::size_t count) {
    std::unique_lock lock(mutex_);
    return condition_.wait_for(lock, 2s, [&] {
      return writes_.size() >= count;
    });
  }

  std::vector<std::vector<std::byte>> writes() const {
    std::scoped_lock lock(mutex_);
    return writes_;
  }

 private:
  mutable std::mutex mutex_;
  std::condition_variable condition_;
  std::deque<std::vector<std::byte>> incoming_;
  std::vector<std::vector<std::byte>> writes_;
  std::string endpoint_;
  bool connected_{false};
  bool closed_{false};
};

class RecordingAdapter final : public IBridgeAdapter {
 public:
  void attach(IBridgeHost& host) override {
    std::scoped_lock lock(mutex_);
    host_ = &host;
  }
  void detach() noexcept override {
    std::scoped_lock lock(mutex_);
    host_ = nullptr;
  }
  void handle_request(RequestEnvelope request) override {
    IBridgeHost* current = nullptr;
    {
      std::scoped_lock lock(mutex_);
      requests_.push_back(request);
      current = host_;
    }
    if (current) {
      current->respond(request.id, R"({"state":"stopped"})");
    }
  }

  std::size_t request_count() const {
    std::scoped_lock lock(mutex_);
    return requests_.size();
  }

 private:
  mutable std::mutex mutex_;
  IBridgeHost* host_{nullptr};
  std::vector<RequestEnvelope> requests_;
};

void test_runtime_transport_contract() {
  TemporaryDirectory temporary;
  const auto session_path = write_session_file(
      temporary.path(), R"(\\.\pipe\phoobarium-next-runtime-test)");
  const auto diagnostic_path = temporary.path() / "bridge.log";
  {
    std::ofstream stale(diagnostic_path, std::ios::binary | std::ios::trunc);
    stale << std::string(300 * 1024, 'x');
  }

  auto transport = std::make_unique<ScriptedTransport>();
  auto* scripted = transport.get();
  RecordingAdapter adapter;
  BridgeRuntimeOptions options;
  options.session_file = session_path;
  options.reconnect_delay = 10ms;
  BridgeRuntime runtime(std::move(transport), adapter, std::move(options));
  runtime.start();

  CHECK(scripted->wait_for_writes(1));
  auto written = scripted->writes();
  CHECK(FrameCodec::decode_packet(written[0]).kind == FrameKind::Hello);

  scripted->push(Frame{
      FrameKind::Welcome,
      bytes(R"({"v":2,"type":"welcome","session":"runtime-test","backendInstanceId":"backend-unit-test","capabilities":[],"limits":{"max_payload_bytes":8388608}})")});
  scripted->push(Frame{
      FrameKind::Request,
      bytes(R"({"v":2,"type":"request","id":"state-1","method":"player.getState","params":{}})")});
  scripted->push(Frame{
      FrameKind::Ping,
      bytes(R"({"v":2,"type":"ping","id":"ping-1"})")});

  CHECK(scripted->wait_for_writes(3));
  written = scripted->writes();
  CHECK(adapter.request_count() == 1);
  const auto response = FrameCodec::decode_packet(written[1]);
  CHECK(response.kind == FrameKind::Response);
  CHECK(response.payload_as_string() ==
        R"({"v":2,"type":"response","id":"state-1","ok":true,"result":{"state":"stopped"}})");
  const auto pong = FrameCodec::decode_packet(written[2]);
  CHECK(pong.kind == FrameKind::Pong);
  CHECK(pong.payload_as_string() ==
        R"({"v":2,"type":"pong","seq":1,"id":"ping-1"})");
  runtime.stop();

  std::ifstream diagnostic(diagnostic_path, std::ios::binary);
  const std::string diagnostic_text{
      std::istreambuf_iterator<char>(diagnostic),
      std::istreambuf_iterator<char>()};
  CHECK(diagnostic_text.size() < 256 * 1024);
  CHECK(diagnostic_text.find("bridge runtime started") != std::string::npos);
  CHECK(diagnostic_text.find("WELCOME accepted") != std::string::npos);
  CHECK(diagnostic_text.find(session_path.string()) == std::string::npos);
  CHECK(diagnostic_text.find("state-1") == std::string::npos);
  CHECK(diagnostic_text.find("player.getState") == std::string::npos);
}

}  // namespace

int main() {
#ifdef _WIN32
  _putenv_s("PHOOBARIUM_BACKEND_INSTANCE_ID", "backend-unit-test");
#else
  setenv("PHOOBARIUM_BACKEND_INSTANCE_ID", "backend-unit-test", 1);
#endif
  test_wire_contract();
  test_limits_and_streaming();
  test_envelopes();
  test_session_discovery();
  test_runtime_transport_contract();

  if (failures != 0) {
    std::cerr << failures << " test(s) failed\n";
    return 1;
  }
  std::cout << "All foo_phoobarium_bridge standalone tests passed\n";
  return 0;
}
