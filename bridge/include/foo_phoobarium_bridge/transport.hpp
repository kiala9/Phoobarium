#pragma once

#include <cstddef>
#include <memory>
#include <span>
#include <stdexcept>
#include <stop_token>
#include <string>

namespace phoobarium::bridge {

class TransportError final : public std::runtime_error {
 public:
  using std::runtime_error::runtime_error;
};

// A Transport instance owns one client connection. Implementations must make
// close() safe to call from another thread to unblock connect()/read_some().
// write_all() may be called by foobar callbacks and must serialize writers.
class ITransport {
 public:
  virtual ~ITransport() = default;

  virtual void connect(std::string endpoint, std::stop_token stop) = 0;
  [[nodiscard]] virtual std::size_t read_some(
      std::span<std::byte> destination, std::stop_token stop) = 0;
  virtual void write_all(std::span<const std::byte> source) = 0;
  virtual void close() noexcept = 0;
};

[[nodiscard]] std::unique_ptr<ITransport> make_named_pipe_client_transport();

}  // namespace phoobarium::bridge
