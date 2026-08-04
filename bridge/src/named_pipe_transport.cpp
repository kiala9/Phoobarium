#include "foo_phoobarium_bridge/transport.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <mutex>
#include <string_view>
#include <thread>

#ifdef _WIN32
#include <Windows.h>
#endif

namespace phoobarium::bridge {

#ifdef _WIN32
namespace {

[[nodiscard]] std::wstring utf8_to_wide(std::string_view value) {
  if (value.empty()) {
    return {};
  }
  const auto count =
      MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                          static_cast<int>(value.size()), nullptr, 0);
  if (count <= 0) {
    throw TransportError("named-pipe endpoint is not valid UTF-8");
  }
  std::wstring output(static_cast<std::size_t>(count), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                          static_cast<int>(value.size()), output.data(),
                          count) != count) {
    throw TransportError("failed to convert named-pipe endpoint");
  }
  return output;
}

[[nodiscard]] std::string windows_error(std::string_view operation,
                                        DWORD code = GetLastError()) {
  return std::string(operation) + " failed with Win32 error " +
         std::to_string(code);
}

class EventHandle {
public:
  EventHandle() : handle_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {
    if (handle_ == nullptr) {
      throw TransportError(windows_error("CreateEventW"));
    }
  }
  ~EventHandle() {
    if (handle_ != nullptr) {
      CloseHandle(handle_);
    }
  }
  EventHandle(const EventHandle &) = delete;
  EventHandle &operator=(const EventHandle &) = delete;
  [[nodiscard]] HANDLE get() const noexcept { return handle_; }

private:
  HANDLE handle_{nullptr};
};

[[nodiscard]] bool is_disconnect_error(DWORD error) noexcept {
  return error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED ||
         error == ERROR_OPERATION_ABORTED || error == ERROR_NO_DATA;
}

class NamedPipeClientTransport final : public ITransport {
public:
  ~NamedPipeClientTransport() override { close(); }

  void connect(std::string endpoint, std::stop_token stop) override {
    close();
    const auto pipe_name = utf8_to_wide(endpoint);

    while (!stop.stop_requested()) {
      if (!WaitNamedPipeW(pipe_name.c_str(), 200)) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PIPE_BUSY ||
            error == ERROR_SEM_TIMEOUT) {
          continue;
        }
        throw TransportError(windows_error("WaitNamedPipeW", error));
      }

      const auto handle = CreateFileW(
          pipe_name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
          OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED, nullptr);
      if (handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_PIPE_BUSY || error == ERROR_FILE_NOT_FOUND) {
          continue;
        }
        throw TransportError(windows_error("CreateFileW", error));
      }

      DWORD mode = PIPE_READMODE_BYTE;
      if (!SetNamedPipeHandleState(handle, &mode, nullptr, nullptr)) {
        const auto error = GetLastError();
        CloseHandle(handle);
        throw TransportError(windows_error("SetNamedPipeHandleState", error));
      }

      std::scoped_lock lock(handle_mutex_);
      if (stop.stop_requested()) {
        CloseHandle(handle);
        throw TransportError("named-pipe connect was cancelled");
      }
      handle_ = handle;
      return;
    }
    throw TransportError("named-pipe connect was cancelled");
  }

  std::size_t read_some(std::span<std::byte> destination,
                        std::stop_token stop) override {
    if (destination.empty()) {
      return 0;
    }
    const auto handle = current_handle();
    if (handle == INVALID_HANDLE_VALUE || stop.stop_requested()) {
      return 0;
    }

    DWORD read = 0;
    const auto requested =
        static_cast<DWORD>(std::min<std::size_t>(destination.size(), MAXDWORD));
    EventHandle event;
    OVERLAPPED operation{};
    operation.hEvent = event.get();
    if (!ReadFile(handle, destination.data(), requested, &read, &operation)) {
      auto error = GetLastError();
      if (error == ERROR_IO_PENDING) {
        while (!stop.stop_requested()) {
          const auto wait = WaitForSingleObject(event.get(), 50);
          if (wait == WAIT_OBJECT_0) {
            break;
          }
          if (wait == WAIT_FAILED) {
            throw TransportError(windows_error("WaitForSingleObject"));
          }
        }
        if (stop.stop_requested()) {
          CancelIoEx(handle, &operation);
          static_cast<void>(WaitForSingleObject(event.get(), INFINITE));
          return 0;
        }
        if (!GetOverlappedResult(handle, &operation, &read, FALSE)) {
          error = GetLastError();
          if (is_disconnect_error(error)) {
            return 0;
          }
          throw TransportError(
              windows_error("GetOverlappedResult(ReadFile)", error));
        }
      } else if (is_disconnect_error(error) || stop.stop_requested()) {
        return 0;
      } else {
        throw TransportError(windows_error("ReadFile", error));
      }
    }
    return read;
  }

  void write_all(std::span<const std::byte> source) override {
    std::scoped_lock write_lock(write_mutex_);
    const auto handle = current_handle();
    if (handle == INVALID_HANDLE_VALUE) {
      throw TransportError("named pipe is not connected");
    }

    std::size_t offset = 0;
    while (offset < source.size()) {
      const auto requested = static_cast<DWORD>(
          std::min<std::size_t>(source.size() - offset, MAXDWORD));
      DWORD written = 0;
      EventHandle event;
      OVERLAPPED operation{};
      operation.hEvent = event.get();
      if (!WriteFile(handle, source.data() + offset, requested, &written,
                     &operation)) {
        auto error = GetLastError();
        if (error == ERROR_IO_PENDING) {
          const auto wait = WaitForSingleObject(event.get(), INFINITE);
          if (wait != WAIT_OBJECT_0) {
            throw TransportError(windows_error("WaitForSingleObject"));
          }
          if (!GetOverlappedResult(handle, &operation, &written, FALSE)) {
            error = GetLastError();
            throw TransportError(
                windows_error("GetOverlappedResult(WriteFile)", error));
          }
        } else {
          throw TransportError(windows_error("WriteFile", error));
        }
      }
      if (written == 0) {
        throw TransportError("WriteFile made no progress");
      }
      offset += written;
    }
  }

  void close() noexcept override {
    HANDLE handle = INVALID_HANDLE_VALUE;
    {
      std::scoped_lock lock(handle_mutex_);
      std::swap(handle, handle_);
    }
    if (handle != INVALID_HANDLE_VALUE) {
      CancelIoEx(handle, nullptr);
      CloseHandle(handle);
    }
  }

private:
  [[nodiscard]] HANDLE current_handle() const noexcept {
    std::scoped_lock lock(handle_mutex_);
    return handle_;
  }

  mutable std::mutex handle_mutex_;
  std::mutex write_mutex_;
  HANDLE handle_{INVALID_HANDLE_VALUE};
};

} // namespace

std::unique_ptr<ITransport> make_named_pipe_client_transport() {
  return std::make_unique<NamedPipeClientTransport>();
}

#else

namespace {
class UnsupportedNamedPipeTransport final : public ITransport {
public:
  void connect(std::string, std::stop_token) override {
    throw TransportError(
        "Windows named pipes are unavailable on this platform");
  }
  std::size_t read_some(std::span<std::byte>, std::stop_token) override {
    return 0;
  }
  void write_all(std::span<const std::byte>) override {
    throw TransportError(
        "Windows named pipes are unavailable on this platform");
  }
  void close() noexcept override {}
};
} // namespace

std::unique_ptr<ITransport> make_named_pipe_client_transport() {
  return std::make_unique<UnsupportedNamedPipeTransport>();
}

#endif

} // namespace phoobarium::bridge
