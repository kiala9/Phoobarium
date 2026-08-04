#include "foo_phoobarium_bridge/session.hpp"

#include "foo_phoobarium_bridge/envelope.hpp"
#include "foo_phoobarium_bridge/protocol.hpp"
#include "foo_phoobarium_bridge/transport.hpp"

#include <charconv>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <optional>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <Windows.h>
#endif

namespace phoobarium::bridge {
namespace {

inline constexpr std::size_t kMaxSessionFileBytes = 64U * 1024U;
inline constexpr std::string_view kPipePrefix =
    R"(\\.\pipe\phoobarium-next-)";

[[nodiscard]] bool is_space(char value) noexcept {
  return value == ' ' || value == '\t' || value == '\r' || value == '\n';
}

[[nodiscard]] std::size_t skip_ws(
    std::string_view json, std::size_t position) noexcept {
  while (position < json.size() && is_space(json[position])) {
    ++position;
  }
  return position;
}

[[nodiscard]] std::size_t string_end(
    std::string_view json, std::size_t start) {
  if (start >= json.size() || json[start] != '"') {
    throw ProtocolError(ErrorCode::InvalidJson, "expected discovery string");
  }
  for (std::size_t index = start + 1; index < json.size(); ++index) {
    if (json[index] == '"') {
      return index + 1;
    }
    if (json[index] == '\\') {
      if (++index >= json.size()) {
        break;
      }
      if (json[index] == 'u') {
        if (index + 4 >= json.size()) {
          break;
        }
        index += 4;
      }
    }
  }
  throw ProtocolError(ErrorCode::InvalidJson, "unterminated discovery string");
}

[[nodiscard]] std::string decode_string(std::string_view raw) {
  if (raw.size() < 2 || raw.front() != '"' || raw.back() != '"') {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "discovery field must be a string");
  }
  std::string output;
  output.reserve(raw.size() - 2);
  for (std::size_t index = 1; index + 1 < raw.size(); ++index) {
    if (raw[index] != '\\') {
      output.push_back(raw[index]);
      continue;
    }
    const char escaped = raw[++index];
    switch (escaped) {
      case '"':
      case '\\':
      case '/':
        output.push_back(escaped);
        break;
      case 'b':
        output.push_back('\b');
        break;
      case 'f':
        output.push_back('\f');
        break;
      case 'n':
        output.push_back('\n');
        break;
      case 'r':
        output.push_back('\r');
        break;
      case 't':
        output.push_back('\t');
        break;
      default:
        throw ProtocolError(
            ErrorCode::InvalidJson,
            "unsupported escape in discovery protocol field");
    }
  }
  return output;
}

[[nodiscard]] std::size_t value_end(
    std::string_view json, std::size_t start) {
  start = skip_ws(json, start);
  if (start >= json.size()) {
    throw ProtocolError(ErrorCode::InvalidJson, "missing discovery value");
  }
  if (json[start] == '"') {
    return string_end(json, start);
  }
  if (json[start] == '{' || json[start] == '[') {
    std::vector<char> expected{
        json[start] == '{' ? '}' : ']'};
    for (std::size_t index = start + 1; index < json.size(); ++index) {
      if (json[index] == '"') {
        index = string_end(json, index) - 1;
      } else if (json[index] == '{') {
        expected.push_back('}');
      } else if (json[index] == '[') {
        expected.push_back(']');
      } else if (json[index] == '}' || json[index] == ']') {
        if (expected.empty() || expected.back() != json[index]) {
          throw ProtocolError(
              ErrorCode::InvalidJson,
              "mismatched discovery JSON container");
        }
        expected.pop_back();
        if (expected.empty()) {
          return index + 1;
        }
      }
      if (expected.size() > 64) {
        throw ProtocolError(
            ErrorCode::InvalidJson, "discovery JSON is too deeply nested");
      }
    }
    throw ProtocolError(
        ErrorCode::InvalidJson, "unterminated discovery JSON container");
  }

  auto end = start;
  while (end < json.size() && json[end] != ',' && json[end] != '}' &&
         json[end] != ']') {
    ++end;
  }
  while (end > start && is_space(json[end - 1])) {
    --end;
  }
  if (end == start) {
    throw ProtocolError(ErrorCode::InvalidJson, "empty discovery value");
  }
  return end;
}

[[nodiscard]] std::optional<std::string_view> raw_field(
    std::string_view json, std::string_view wanted) {
  auto position = skip_ws(json, 0);
  if (position >= json.size() || json[position++] != '{') {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "session.json must contain an object");
  }
  position = skip_ws(json, position);
  while (position < json.size() && json[position] != '}') {
    const auto key_end = string_end(json, position);
    const auto key = decode_string(json.substr(position, key_end - position));
    position = skip_ws(json, key_end);
    if (position >= json.size() || json[position++] != ':') {
      throw ProtocolError(ErrorCode::InvalidJson, "invalid session.json object");
    }
    const auto value_start = skip_ws(json, position);
    const auto value_finish = value_end(json, value_start);
    if (key == wanted) {
      return json.substr(value_start, value_finish - value_start);
    }
    position = skip_ws(json, value_finish);
    if (position < json.size() && json[position] == ',') {
      position = skip_ws(json, position + 1);
    } else if (position >= json.size() || json[position] != '}') {
      throw ProtocolError(ErrorCode::InvalidJson, "invalid session.json object");
    }
  }
  return std::nullopt;
}

[[nodiscard]] std::string required_string(
    std::string_view json, std::string_view name,
    std::size_t maximum_length) {
  const auto raw = raw_field(json, name);
  if (!raw) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "missing session field: " + std::string(name));
  }
  auto result = decode_string(*raw);
  if (result.empty() || result.size() > maximum_length) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "invalid session field: " + std::string(name));
  }
  return result;
}

[[nodiscard]] std::uint32_t required_u32(
    std::string_view json, std::string_view name) {
  const auto raw = raw_field(json, name);
  if (!raw) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "missing session field: " + std::string(name));
  }
  std::uint32_t result{};
  const auto parsed =
      std::from_chars(raw->data(), raw->data() + raw->size(), result);
  if (parsed.ec != std::errc{} || parsed.ptr != raw->data() + raw->size()) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "session field is not a u32: " + std::string(name));
  }
  return result;
}

[[nodiscard]] std::string required_backend_instance_environment() {
#ifdef _WIN32
  const auto needed = GetEnvironmentVariableW(
      L"PHOOBARIUM_BACKEND_INSTANCE_ID", nullptr, 0);
  if (needed <= 1) {
    throw ProtocolError(
        ErrorCode::AuthenticationFailed,
        "PHOOBARIUM_BACKEND_INSTANCE_ID is not available");
  }
  std::wstring wide(needed, L'\0');
  const auto written = GetEnvironmentVariableW(
      L"PHOOBARIUM_BACKEND_INSTANCE_ID", wide.data(), needed);
  if (written == 0 || written >= needed) {
    throw ProtocolError(
        ErrorCode::AuthenticationFailed,
        "failed to read PHOOBARIUM_BACKEND_INSTANCE_ID");
  }
  wide.resize(written);
  const auto utf8_size = WideCharToMultiByte(
      CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(),
      static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
  if (utf8_size <= 0) {
    throw ProtocolError(
        ErrorCode::AuthenticationFailed,
        "backend instance identity is not valid Unicode");
  }
  std::string utf8(static_cast<std::size_t>(utf8_size), '\0');
  WideCharToMultiByte(
      CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(),
      static_cast<int>(wide.size()), utf8.data(), utf8_size, nullptr, nullptr);
  return utf8;
#else
  const char* value = std::getenv("PHOOBARIUM_BACKEND_INSTANCE_ID");
  if (value == nullptr || *value == '\0') {
    throw ProtocolError(
        ErrorCode::AuthenticationFailed,
        "PHOOBARIUM_BACKEND_INSTANCE_ID is not available");
  }
  return value;
#endif
}

}  // namespace

std::filesystem::path default_run_directory() {
#ifdef _WIN32
  const auto needed = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
  if (needed == 0) {
    throw ProtocolError(
        ErrorCode::InternalError, "LOCALAPPDATA is not available");
  }
  std::wstring value(needed, L'\0');
  const auto written =
      GetEnvironmentVariableW(L"LOCALAPPDATA", value.data(), needed);
  if (written == 0 || written >= needed) {
    throw ProtocolError(
        ErrorCode::InternalError, "failed to read LOCALAPPDATA");
  }
  value.resize(written);
  return std::filesystem::path(value) / "Foobaka" / "run";
#else
  if (const char* local_app_data = std::getenv("LOCALAPPDATA")) {
    return std::filesystem::path(local_app_data) / "Foobaka" / "run";
  }
  throw ProtocolError(
      ErrorCode::InternalError, "LOCALAPPDATA is not available");
#endif
}

std::filesystem::path default_session_file() {
#ifdef _WIN32
  const auto needed =
      GetEnvironmentVariableW(L"PHOOBARIUM_SESSION_FILE", nullptr, 0);
  if (needed > 1) {
    std::wstring value(needed, L'\0');
    const auto written = GetEnvironmentVariableW(
        L"PHOOBARIUM_SESSION_FILE", value.data(), needed);
    if (written > 0 && written < needed) {
      value.resize(written);
      return std::filesystem::path(value);
    }
  }
#else
  if (const char* value = std::getenv("PHOOBARIUM_SESSION_FILE");
      value != nullptr && *value != '\0') {
    return std::filesystem::path(value);
  }
#endif
  return default_run_directory() / "session.json";
}

SessionInfo discover_session(const std::filesystem::path& session_file) {
  std::error_code size_error;
  const auto size = std::filesystem::file_size(session_file, size_error);
  if (size_error) {
    throw TransportError(
        "session.json is not available: " + size_error.message());
  }
  if (size == 0 || size > kMaxSessionFileBytes) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "session.json has an invalid size");
  }

  std::ifstream stream(session_file, std::ios::binary);
  if (!stream) {
    throw TransportError("failed to open session.json");
  }
  std::string json{
      std::istreambuf_iterator<char>(stream), std::istreambuf_iterator<char>()};
  if (!stream.good() && !stream.eof()) {
    throw TransportError("failed to read session.json");
  }

  SessionInfo session;
  session.protocol_version = required_u32(json, "protocolVersion");
  session.process_id = required_u32(json, "pid");
  session.endpoint = required_string(json, "pipeName", 1024);
  session.session_id = session.endpoint;
  session.token = required_string(json, "token", 512);
  session.app_version = required_string(json, "appVersion", 128);
  session.backend_instance_id =
      required_string(json, "backendInstanceId", 128);
  session.mode = required_string(json, "mode", 32);
  session.created_at_utc = required_string(json, "createdAt", 128);
  session.expires_at_utc = required_string(json, "expiresAt", 128);

  if (session.protocol_version != kProtocolVersion) {
    throw ProtocolError(
        ErrorCode::UnsupportedVersion,
        "session.json protocolVersion is not supported");
  }
  if (!session.endpoint.starts_with(kPipePrefix)) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "session pipeName is outside the phoobarium-next namespace");
  }
  if (session.token.size() < 32) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "session token is too short");
  }
  if (session.mode != "managed" && session.mode != "legacy_migration") {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "session mode is not supported");
  }
  const auto environment_instance =
      required_backend_instance_environment();
  if (!constant_time_equal(
          environment_instance, session.backend_instance_id)) {
    throw ProtocolError(
        ErrorCode::AuthenticationFailed,
        "backend instance environment does not match session.json");
  }
  return session;
}

}  // namespace phoobarium::bridge
