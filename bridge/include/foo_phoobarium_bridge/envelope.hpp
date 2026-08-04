#pragma once

#include "foo_phoobarium_bridge/protocol.hpp"

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace phoobarium::bridge {

struct HandshakeRequest {
  std::uint32_t protocol{};
  std::string token;
  std::string client;
  std::string backend_instance_id;
  std::string bridge_version;
  std::string foobar_version;
  std::string architecture;
  std::vector<std::string> capabilities;
};

struct RequestEnvelope {
  std::string id;
  std::string method;
  std::string params_json{"null"};
};

[[nodiscard]] HandshakeRequest parse_handshake(std::string_view json);
void validate_welcome(std::string_view json);
[[nodiscard]] RequestEnvelope parse_request(std::string_view json);
[[nodiscard]] std::string parse_ping_id(std::string_view json);

[[nodiscard]] std::string make_hello(
    std::string_view token, std::string_view client,
    std::string_view backend_instance_id, std::string_view bridge_version,
    std::string_view foobar_version, std::string_view architecture,
    std::span<const std::string> capabilities);
[[nodiscard]] std::string make_welcome(
    std::string_view session_id, std::span<const std::string> capabilities);
[[nodiscard]] std::string make_response(
    std::string_view id, std::string_view result_json);
[[nodiscard]] std::string make_error(
    std::optional<std::string_view> id, ErrorCode code,
    std::string_view message, std::string_view details_json = "null");
[[nodiscard]] std::string make_event(
    std::uint64_t sequence, std::string_view event,
    std::string_view data_json);
[[nodiscard]] std::string make_pong(
    std::uint64_t sequence, std::string_view ping_id);

[[nodiscard]] std::string escape_json_string(std::string_view value);
[[nodiscard]] bool constant_time_equal(
    std::string_view left, std::string_view right) noexcept;

}  // namespace phoobarium::bridge
