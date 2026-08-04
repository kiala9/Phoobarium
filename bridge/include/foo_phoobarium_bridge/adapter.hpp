#pragma once

#include "foo_phoobarium_bridge/envelope.hpp"

#include <cstdint>
#include <string_view>

namespace phoobarium::bridge {

// Thread-safe response/event surface implemented by BridgeRuntime.
class IBridgeHost {
 public:
  virtual ~IBridgeHost() = default;

  virtual void respond(
      std::string_view request_id, std::string_view result_json) = 0;
  virtual void fail(
      std::string_view request_id, ErrorCode code, std::string_view message,
      std::string_view details_json = "null") = 0;
  [[nodiscard]] virtual std::uint64_t publish_event(
      std::string_view event, std::string_view data_json) = 0;
  virtual void publish_binary(
      std::uint64_t sequence, std::string_view transfer_id,
      std::span<const std::byte> bytes) = 0;
};

// The runtime invokes handle_request on its dedicated IO thread. A foobar SDK
// implementation MUST marshal every SDK call onto foobar's main thread and may
// complete through IBridgeHost later. SDK callbacks may call publish_*.
class IBridgeAdapter {
 public:
  virtual ~IBridgeAdapter() = default;

  virtual void attach(IBridgeHost& host) = 0;
  virtual void detach() noexcept = 0;
  virtual void handle_request(RequestEnvelope request) = 0;
};

}  // namespace phoobarium::bridge
