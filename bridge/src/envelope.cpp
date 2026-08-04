#include "foo_phoobarium_bridge/envelope.hpp"

#include <algorithm>
#include <charconv>
#include <cctype>
#include <cmath>
#include <limits>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace phoobarium::bridge {
namespace {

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
    throw ProtocolError(ErrorCode::InvalidJson, "expected JSON string");
  }
  for (std::size_t i = start + 1; i < json.size(); ++i) {
    const char value = json[i];
    if (value == '"') {
      return i + 1;
    }
    if (static_cast<unsigned char>(value) < 0x20U) {
      throw ProtocolError(
          ErrorCode::InvalidJson, "unescaped control character in JSON string");
    }
    if (value != '\\') {
      continue;
    }
    if (++i >= json.size()) {
      break;
    }
    if (json[i] == 'u') {
      if (i + 4 >= json.size()) {
        break;
      }
      for (std::size_t digit = 1; digit <= 4; ++digit) {
        if (!std::isxdigit(
                static_cast<unsigned char>(json[i + digit]))) {
          throw ProtocolError(
              ErrorCode::InvalidJson, "invalid JSON unicode escape");
        }
      }
      i += 4;
    } else if (
        std::string_view{"\"\\/bfnrt"}.find(json[i]) ==
        std::string_view::npos) {
      throw ProtocolError(ErrorCode::InvalidJson, "invalid JSON escape");
    }
  }
  throw ProtocolError(ErrorCode::InvalidJson, "unterminated JSON string");
}

[[nodiscard]] std::size_t value_end(
    std::string_view json, std::size_t start) {
  start = skip_ws(json, start);
  if (start >= json.size()) {
    throw ProtocolError(ErrorCode::InvalidJson, "missing JSON value");
  }
  if (json[start] == '"') {
    return string_end(json, start);
  }
  if (json[start] == '{' || json[start] == '[') {
    std::vector<char> expected_closers{
        json[start] == '{' ? '}' : ']'};
    for (std::size_t i = start + 1; i < json.size(); ++i) {
      if (json[i] == '"') {
        i = string_end(json, i) - 1;
        continue;
      }
      if (json[i] == '{') {
        expected_closers.push_back('}');
      } else if (json[i] == '[') {
        expected_closers.push_back(']');
      } else if (json[i] == '}' || json[i] == ']') {
        if (expected_closers.empty() ||
            expected_closers.back() != json[i]) {
          throw ProtocolError(
              ErrorCode::InvalidJson, "mismatched JSON container");
        }
        expected_closers.pop_back();
        if (expected_closers.empty()) {
          return i + 1;
        }
      }
      if (expected_closers.size() > 256) {
        throw ProtocolError(
            ErrorCode::InvalidJson, "JSON nesting is too deep");
      }
    }
    throw ProtocolError(ErrorCode::InvalidJson, "unterminated JSON container");
  }

  std::size_t end = start;
  while (end < json.size() && json[end] != ',' && json[end] != '}' &&
         json[end] != ']') {
    ++end;
  }
  while (end > start && is_space(json[end - 1])) {
    --end;
  }
  if (end == start) {
    throw ProtocolError(ErrorCode::InvalidJson, "empty JSON value");
  }
  return end;
}

[[nodiscard]] unsigned hex_value(char value) {
  if (value >= '0' && value <= '9') {
    return static_cast<unsigned>(value - '0');
  }
  if (value >= 'a' && value <= 'f') {
    return static_cast<unsigned>(value - 'a' + 10);
  }
  return static_cast<unsigned>(value - 'A' + 10);
}

void append_utf8(std::string& output, std::uint32_t code_point) {
  if (code_point <= 0x7FU) {
    output.push_back(static_cast<char>(code_point));
  } else if (code_point <= 0x7FFU) {
    output.push_back(static_cast<char>(0xC0U | (code_point >> 6U)));
    output.push_back(static_cast<char>(0x80U | (code_point & 0x3FU)));
  } else if (code_point <= 0xFFFFU) {
    output.push_back(static_cast<char>(0xE0U | (code_point >> 12U)));
    output.push_back(
        static_cast<char>(0x80U | ((code_point >> 6U) & 0x3FU)));
    output.push_back(static_cast<char>(0x80U | (code_point & 0x3FU)));
  } else {
    output.push_back(static_cast<char>(0xF0U | (code_point >> 18U)));
    output.push_back(
        static_cast<char>(0x80U | ((code_point >> 12U) & 0x3FU)));
    output.push_back(
        static_cast<char>(0x80U | ((code_point >> 6U) & 0x3FU)));
    output.push_back(static_cast<char>(0x80U | (code_point & 0x3FU)));
  }
}

[[nodiscard]] std::string decode_string(std::string_view raw) {
  if (raw.size() < 2 || raw.front() != '"' || raw.back() != '"') {
    throw ProtocolError(ErrorCode::InvalidEnvelope, "field must be a string");
  }
  std::string output;
  output.reserve(raw.size() - 2);
  for (std::size_t i = 1; i + 1 < raw.size(); ++i) {
    if (raw[i] != '\\') {
      output.push_back(raw[i]);
      continue;
    }
    const char escaped = raw[++i];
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
      case 'u': {
        std::uint32_t code_point = 0;
        for (std::size_t digit = 0; digit < 4; ++digit) {
          code_point = (code_point << 4U) | hex_value(raw[++i]);
        }
        // Keep the parser compact while still rejecting invalid isolated
        // surrogates. Supplementary-plane client names are not protocol keys.
        if (code_point >= 0xD800U && code_point <= 0xDFFFU) {
          throw ProtocolError(
              ErrorCode::InvalidEnvelope,
              "surrogate escapes are not accepted in protocol key fields");
        }
        append_utf8(output, code_point);
        break;
      }
      default:
        throw ProtocolError(ErrorCode::InvalidJson, "invalid JSON escape");
    }
  }
  return output;
}

[[nodiscard]] std::optional<std::string_view> field(
    std::string_view json, std::string_view wanted) {
  std::size_t position = skip_ws(json, 0);
  if (position >= json.size() || json[position++] != '{') {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "envelope must be a JSON object");
  }
  position = skip_ws(json, position);
  while (position < json.size() && json[position] != '}') {
    const auto key_end = string_end(json, position);
    const auto key = decode_string(json.substr(position, key_end - position));
    position = skip_ws(json, key_end);
    if (position >= json.size() || json[position++] != ':') {
      throw ProtocolError(ErrorCode::InvalidJson, "missing object colon");
    }
    const auto start = skip_ws(json, position);
    const auto end = value_end(json, start);
    if (key == wanted) {
      return json.substr(start, end - start);
    }
    position = skip_ws(json, end);
    if (position < json.size() && json[position] == ',') {
      position = skip_ws(json, position + 1);
    } else if (position >= json.size() || json[position] != '}') {
      throw ProtocolError(ErrorCode::InvalidJson, "missing object comma");
    }
  }
  if (position >= json.size() || json[position] != '}') {
    throw ProtocolError(ErrorCode::InvalidJson, "unterminated object");
  }
  if (skip_ws(json, position + 1) != json.size()) {
    throw ProtocolError(ErrorCode::InvalidJson, "trailing JSON data");
  }
  return std::nullopt;
}

[[nodiscard]] std::string required_string(
    std::string_view json, std::string_view name,
    std::size_t maximum_length) {
  const auto raw = field(json, name);
  if (!raw) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "missing required field: " + std::string(name));
  }
  auto value = decode_string(*raw);
  if (value.empty() || value.size() > maximum_length) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "invalid field length: " + std::string(name));
  }
  return value;
}

[[nodiscard]] std::uint32_t required_u32(
    std::string_view json, std::string_view name) {
  const auto raw = field(json, name);
  if (!raw) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope,
        "missing required field: " + std::string(name));
  }
  std::uint32_t result{};
  const auto parsed =
      std::from_chars(raw->data(), raw->data() + raw->size(), result);
  if (parsed.ec != std::errc{} || parsed.ptr != raw->data() + raw->size()) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "field must be a u32: " + std::string(name));
  }
  return result;
}

[[nodiscard]] bool valid_json_value(std::string_view value) {
  try {
    const auto start = skip_ws(value, 0);
    const auto end = value_end(value, start);
    if (skip_ws(value, end) != value.size()) {
      return false;
    }
    if (value[start] == '{' || value[start] == '[' || value[start] == '"') {
      return true;
    }
    const auto primitive = value.substr(start, end - start);
    if (primitive == "true" || primitive == "false" || primitive == "null") {
      return true;
    }
    double number{};
    const auto parsed = std::from_chars(
        primitive.data(), primitive.data() + primitive.size(), number,
        std::chars_format::general);
    return parsed.ec == std::errc{} &&
           parsed.ptr == primitive.data() + primitive.size() &&
           std::isfinite(number);
  } catch (const ProtocolError&) {
    return false;
  }
}

[[nodiscard]] std::vector<std::string> string_array(
    std::optional<std::string_view> raw) {
  std::vector<std::string> values;
  if (!raw) {
    return values;
  }
  std::size_t position = skip_ws(*raw, 0);
  if (position >= raw->size() || (*raw)[position++] != '[') {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "capabilities must be an array");
  }
  position = skip_ws(*raw, position);
  while (position < raw->size() && (*raw)[position] != ']') {
    const auto end = string_end(*raw, position);
    auto value = decode_string(raw->substr(position, end - position));
    if (value.empty() || value.size() > 128) {
      throw ProtocolError(
          ErrorCode::InvalidEnvelope, "invalid capability name");
    }
    values.push_back(std::move(value));
    if (values.size() > 128) {
      throw ProtocolError(
          ErrorCode::InvalidEnvelope, "too many capabilities");
    }
    position = skip_ws(*raw, end);
    if (position < raw->size() && (*raw)[position] == ',') {
      position = skip_ws(*raw, position + 1);
    } else if (position >= raw->size() || (*raw)[position] != ']') {
      throw ProtocolError(
          ErrorCode::InvalidJson, "missing array comma");
    }
  }
  if (position >= raw->size() || (*raw)[position] != ']' ||
      skip_ws(*raw, position + 1) != raw->size()) {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "invalid capabilities array");
  }
  return values;
}

[[nodiscard]] std::string capability_array(
    std::span<const std::string> values) {
  std::string output{"["};
  for (std::size_t index = 0; index < values.size(); ++index) {
    if (index != 0) {
      output.push_back(',');
    }
    output.push_back('"');
    output += escape_json_string(values[index]);
    output.push_back('"');
  }
  output.push_back(']');
  return output;
}

}  // namespace

HandshakeRequest parse_handshake(std::string_view json) {
  const auto type = required_string(json, "type", 32);
  if (type != "hello") {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "HELLO frame must contain type=hello");
  }
  HandshakeRequest request;
  request.protocol = required_u32(json, "v");
  request.token = required_string(json, "token", 256);
  request.client = required_string(json, "client", 256);
  request.backend_instance_id =
      required_string(json, "backendInstanceId", 128);
  request.bridge_version = required_string(json, "bridgeVersion", 128);
  request.foobar_version = required_string(json, "foobarVersion", 128);
  request.architecture = required_string(json, "architecture", 32);
  request.capabilities = string_array(field(json, "capabilities"));
  return request;
}

void validate_welcome(std::string_view json) {
  if (required_u32(json, "v") != kProtocolVersion ||
      required_string(json, "type", 32) != "welcome") {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "invalid welcome envelope version/type");
  }
  (void)required_string(json, "session", 256);
  (void)required_string(json, "backendInstanceId", 128);
}

RequestEnvelope parse_request(std::string_view json) {
  if (required_u32(json, "v") != kProtocolVersion ||
      required_string(json, "type", 32) != "request") {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "invalid request envelope version/type");
  }
  RequestEnvelope request;
  request.id = required_string(json, "id", 128);
  request.method = required_string(json, "method", 256);
  if (const auto params = field(json, "params")) {
    if (!valid_json_value(*params)) {
      throw ProtocolError(ErrorCode::InvalidJson, "params is not valid JSON");
    }
    request.params_json.assign(*params);
  }
  return request;
}

std::string parse_ping_id(std::string_view json) {
  if (required_u32(json, "v") != kProtocolVersion ||
      required_string(json, "type", 32) != "ping") {
    throw ProtocolError(
        ErrorCode::InvalidEnvelope, "invalid ping envelope version/type");
  }
  return required_string(json, "id", 128);
}

std::string make_hello(
    std::string_view token, std::string_view client,
    std::string_view backend_instance_id, std::string_view bridge_version,
    std::string_view foobar_version, std::string_view architecture,
    std::span<const std::string> capabilities) {
  return "{\"v\":2,\"type\":\"hello\",\"token\":\"" +
         escape_json_string(token) + "\",\"client\":\"" +
         escape_json_string(client) + "\",\"backendInstanceId\":\"" +
         escape_json_string(backend_instance_id) +
         "\",\"bridgeVersion\":\"" + escape_json_string(bridge_version) +
         "\",\"foobarVersion\":\"" + escape_json_string(foobar_version) +
         "\",\"architecture\":\"" + escape_json_string(architecture) +
         "\",\"capabilities\":" +
         capability_array(capabilities) + "}";
}

std::string make_welcome(
    std::string_view session_id, std::span<const std::string> capabilities) {
  return "{\"v\":2,\"type\":\"welcome\",\"session\":\"" +
         escape_json_string(session_id) + "\",\"capabilities\":" +
         capability_array(capabilities) +
         ",\"limits\":{\"max_payload_bytes\":8388608}}";
}

std::string make_response(
    std::string_view id, std::string_view result_json) {
  if (!valid_json_value(result_json)) {
    throw ProtocolError(ErrorCode::InvalidJson, "result is not valid JSON");
  }
  return "{\"v\":2,\"type\":\"response\",\"id\":\"" +
         escape_json_string(id) + "\",\"ok\":true,\"result\":" +
         std::string(result_json) + "}";
}

std::string make_error(
    std::optional<std::string_view> id, ErrorCode code,
    std::string_view message, std::string_view details_json) {
  if (!valid_json_value(details_json)) {
    throw ProtocolError(ErrorCode::InvalidJson, "details is not valid JSON");
  }
  std::string output{"{\"v\":2,\"type\":\"error\",\"id\":"};
  if (id) {
    output += "\"" + escape_json_string(*id) + "\"";
  } else {
    output += "null";
  }
  output += ",\"code\":\"";
  output += error_code_name(code);
  output += "\",\"message\":\"";
  output += escape_json_string(message);
  output += "\",\"details\":";
  output += details_json;
  output.push_back('}');
  return output;
}

std::string make_event(
    std::uint64_t sequence, std::string_view event,
    std::string_view data_json) {
  if (!valid_json_value(data_json)) {
    throw ProtocolError(ErrorCode::InvalidJson, "event data is not valid JSON");
  }
  return "{\"v\":2,\"type\":\"event\",\"seq\":" +
         std::to_string(sequence) + ",\"event\":\"" +
         escape_json_string(event) + "\",\"data\":" +
         std::string(data_json) + "}";
}

std::string make_pong(std::uint64_t sequence, std::string_view ping_id) {
  return "{\"v\":2,\"type\":\"pong\",\"seq\":" +
         std::to_string(sequence) + ",\"id\":\"" +
         escape_json_string(ping_id) + "\"}";
}

std::string escape_json_string(std::string_view value) {
  constexpr char kHex[] = "0123456789abcdef";
  std::string output;
  output.reserve(value.size());
  for (const unsigned char byte : value) {
    switch (byte) {
      case '"':
        output += "\\\"";
        break;
      case '\\':
        output += "\\\\";
        break;
      case '\b':
        output += "\\b";
        break;
      case '\f':
        output += "\\f";
        break;
      case '\n':
        output += "\\n";
        break;
      case '\r':
        output += "\\r";
        break;
      case '\t':
        output += "\\t";
        break;
      default:
        if (byte < 0x20U) {
          output += "\\u00";
          output.push_back(kHex[(byte >> 4U) & 0x0FU]);
          output.push_back(kHex[byte & 0x0FU]);
        } else {
          output.push_back(static_cast<char>(byte));
        }
    }
  }
  return output;
}

bool constant_time_equal(
    std::string_view left, std::string_view right) noexcept {
  const auto maximum = std::max(left.size(), right.size());
  unsigned difference = static_cast<unsigned>(left.size() ^ right.size());
  for (std::size_t index = 0; index < maximum; ++index) {
    const auto left_value =
        index < left.size() ? static_cast<unsigned char>(left[index]) : 0U;
    const auto right_value =
        index < right.size() ? static_cast<unsigned char>(right[index]) : 0U;
    difference |= left_value ^ right_value;
  }
  return difference == 0;
}

}  // namespace phoobarium::bridge
