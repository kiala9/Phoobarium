#include "foo_phoobarium_bridge/protocol.hpp"

#include <algorithm>
#include <cstring>
#include <limits>
#include <string_view>

namespace phoobarium::bridge {
namespace {

[[nodiscard]] std::uint32_t read_u32_le(
    std::span<const std::byte, 4> bytes) noexcept {
  return std::to_integer<std::uint32_t>(bytes[0]) |
         (std::to_integer<std::uint32_t>(bytes[1]) << 8U) |
         (std::to_integer<std::uint32_t>(bytes[2]) << 16U) |
         (std::to_integer<std::uint32_t>(bytes[3]) << 24U);
}

void write_u32_le(std::uint32_t value, std::span<std::byte, 4> bytes) noexcept {
  bytes[0] = static_cast<std::byte>(value & 0xFFU);
  bytes[1] = static_cast<std::byte>((value >> 8U) & 0xFFU);
  bytes[2] = static_cast<std::byte>((value >> 16U) & 0xFFU);
  bytes[3] = static_cast<std::byte>((value >> 24U) & 0xFFU);
}

}  // namespace

const char* error_code_name(ErrorCode code) noexcept {
  switch (code) {
    case ErrorCode::InvalidFrame:
      return "PROTOCOL_ERROR";
    case ErrorCode::FrameTooLarge:
      return "FRAME_TOO_LARGE";
    case ErrorCode::UnsupportedKind:
      return "PROTOCOL_ERROR";
    case ErrorCode::InvalidJson:
      return "PROTOCOL_ERROR";
    case ErrorCode::InvalidEnvelope:
      return "INVALID_ARGUMENT";
    case ErrorCode::HandshakeRequired:
      return "PROTOCOL_ERROR";
    case ErrorCode::UnsupportedVersion:
      return "VERSION_MISMATCH";
    case ErrorCode::AuthenticationFailed:
      return "AUTH_FAILED";
    case ErrorCode::NotFound:
      return "NOT_FOUND";
    case ErrorCode::UnknownMethod:
      return "UNSUPPORTED";
    case ErrorCode::InvalidParams:
      return "INVALID_ARGUMENT";
    case ErrorCode::Busy:
      return "NOT_READY";
    case ErrorCode::StateConflict:
      return "STATE_CONFLICT";
    case ErrorCode::InternalError:
      return "INTERNAL";
    case ErrorCode::ShuttingDown:
      return "SHUTTING_DOWN";
  }
  return "INTERNAL";
}

bool is_known_frame_kind(std::uint8_t value) noexcept {
  switch (static_cast<FrameKind>(value)) {
    case FrameKind::Hello:
    case FrameKind::Welcome:
    case FrameKind::Request:
    case FrameKind::Response:
    case FrameKind::Event:
    case FrameKind::Ping:
    case FrameKind::Pong:
    case FrameKind::Binary:
    case FrameKind::Error:
      return true;
  }
  return false;
}

std::string Frame::payload_as_string() const {
  return {reinterpret_cast<const char*>(payload.data()), payload.size()};
}

ProtocolError::ProtocolError(ErrorCode code, std::string message)
    : std::runtime_error(std::move(message)), code_(code) {}

std::vector<std::byte> FrameCodec::encode(const Frame& frame) {
  if (!is_known_frame_kind(static_cast<std::uint8_t>(frame.kind))) {
    throw ProtocolError(ErrorCode::UnsupportedKind, "unknown frame kind");
  }
  if (frame.payload.size() > kMaxPayloadBytes) {
    throw ProtocolError(ErrorCode::FrameTooLarge, "payload exceeds 8 MiB");
  }

  std::vector<std::byte> packet(kFrameHeaderBytes + frame.payload.size());
  write_u32_le(
      static_cast<std::uint32_t>(frame.payload.size()),
      std::span<std::byte, 4>(packet.data(), 4));
  packet[4] = static_cast<std::byte>(frame.kind);
  std::copy(frame.payload.begin(), frame.payload.end(), packet.begin() + 5);
  return packet;
}

std::vector<std::byte> FrameCodec::encode_json(
    FrameKind kind, std::string_view json) {
  Frame frame{kind, {}};
  frame.payload.resize(json.size());
  std::memcpy(frame.payload.data(), json.data(), json.size());
  return encode(frame);
}

Frame FrameCodec::decode_packet(std::span<const std::byte> packet) {
  if (packet.size() < kFrameHeaderBytes) {
    throw ProtocolError(ErrorCode::InvalidFrame, "packet is shorter than header");
  }

  const auto declared = read_u32_le(
      std::span<const std::byte, 4>(packet.data(), 4));
  if (declared > kMaxPayloadBytes) {
    throw ProtocolError(ErrorCode::FrameTooLarge, "payload exceeds 8 MiB");
  }
  if (packet.size() != kFrameHeaderBytes + declared) {
    throw ProtocolError(
        ErrorCode::InvalidFrame, "packet length does not match declared payload");
  }

  const auto raw_kind = std::to_integer<std::uint8_t>(packet[4]);
  if (!is_known_frame_kind(raw_kind)) {
    throw ProtocolError(ErrorCode::UnsupportedKind, "unknown frame kind");
  }

  Frame frame{static_cast<FrameKind>(raw_kind), {}};
  frame.payload.assign(packet.begin() + 5, packet.end());
  return frame;
}

std::vector<Frame> StreamDecoder::push(std::span<const std::byte> chunk) {
  buffer_.insert(buffer_.end(), chunk.begin(), chunk.end());
  std::vector<Frame> frames;

  while (buffer_.size() - read_offset_ >= kFrameHeaderBytes) {
    const auto* header = buffer_.data() + read_offset_;
    const auto declared = read_u32_le(
        std::span<const std::byte, 4>(header, 4));
    if (declared > kMaxPayloadBytes) {
      reset();
      throw ProtocolError(ErrorCode::FrameTooLarge, "payload exceeds 8 MiB");
    }

    const auto packet_size = kFrameHeaderBytes + declared;
    if (buffer_.size() - read_offset_ < packet_size) {
      break;
    }

    frames.push_back(FrameCodec::decode_packet(
        std::span<const std::byte>(header, packet_size)));
    read_offset_ += packet_size;
  }

  compact_if_needed();
  return frames;
}

void StreamDecoder::reset() noexcept {
  buffer_.clear();
  read_offset_ = 0;
}

void StreamDecoder::compact_if_needed() {
  if (read_offset_ == 0) {
    return;
  }
  if (read_offset_ == buffer_.size()) {
    reset();
    return;
  }
  if (read_offset_ >= 64U * 1024U || read_offset_ * 2 >= buffer_.size()) {
    buffer_.erase(buffer_.begin(), buffer_.begin() + read_offset_);
    read_offset_ = 0;
  }
}

}  // namespace phoobarium::bridge
