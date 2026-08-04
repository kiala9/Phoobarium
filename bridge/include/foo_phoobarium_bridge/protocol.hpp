#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>
#include <stdexcept>
#include <string>
#include <vector>

namespace phoobarium::bridge {

inline constexpr std::uint32_t kProtocolVersion = 2;
inline constexpr std::uint32_t kMaxPayloadBytes = 8U * 1024U * 1024U;
inline constexpr std::size_t kFrameHeaderBytes = 5;

// Kinds are semantic and direction-independent. JSON envelopes further
// distinguish request/response/event payloads. Binary frames use Binary.
enum class FrameKind : std::uint8_t {
  Hello = 0x01,
  Welcome = 0x02,
  Request = 0x10,
  Response = 0x11,
  Event = 0x12,
  Ping = 0x20,
  Pong = 0x21,
  Binary = 0x30,
  Error = 0xFF,
};

enum class ErrorCode {
  InvalidFrame,
  FrameTooLarge,
  UnsupportedKind,
  InvalidJson,
  InvalidEnvelope,
  HandshakeRequired,
  UnsupportedVersion,
  AuthenticationFailed,
  NotFound,
  UnknownMethod,
  InvalidParams,
  Busy,
  StateConflict,
  InternalError,
  ShuttingDown,
};

[[nodiscard]] const char* error_code_name(ErrorCode code) noexcept;
[[nodiscard]] bool is_known_frame_kind(std::uint8_t value) noexcept;

struct Frame {
  FrameKind kind{};
  std::vector<std::byte> payload;

  [[nodiscard]] std::string payload_as_string() const;
};

class ProtocolError final : public std::runtime_error {
 public:
  ProtocolError(ErrorCode code, std::string message);

  [[nodiscard]] ErrorCode code() const noexcept { return code_; }

 private:
  ErrorCode code_;
};

// Wire format:
//   u32 payload_length_le (does NOT include the kind byte)
//   u8  kind
//   payload[payload_length]
class FrameCodec final {
 public:
  [[nodiscard]] static std::vector<std::byte> encode(const Frame& frame);
  [[nodiscard]] static std::vector<std::byte> encode_json(
      FrameKind kind, std::string_view json);
  [[nodiscard]] static Frame decode_packet(std::span<const std::byte> packet);
};

class StreamDecoder final {
 public:
  // Appends an arbitrary transport chunk and returns every complete frame.
  // Throws ProtocolError immediately when a declared payload exceeds 8 MiB.
  [[nodiscard]] std::vector<Frame> push(std::span<const std::byte> chunk);
  void reset() noexcept;

  [[nodiscard]] std::size_t buffered_bytes() const noexcept {
    return buffer_.size() - read_offset_;
  }

 private:
  void compact_if_needed();

  std::vector<std::byte> buffer_;
  std::size_t read_offset_{0};
};

}  // namespace phoobarium::bridge
