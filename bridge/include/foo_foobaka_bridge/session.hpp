#pragma once

#include <cstdint>
#include <filesystem>
#include <span>
#include <string>

namespace foobaka::bridge {

struct SessionInfo {
  std::uint32_t protocol_version{1};
  std::uint32_t process_id{};
  std::string session_id;
  std::string endpoint;
  std::string token;
  std::string app_version;
  std::string created_at_utc;
  std::string expires_at_utc;
};

[[nodiscard]] std::filesystem::path default_run_directory();
[[nodiscard]] std::filesystem::path default_session_file();

// Reads the Tauri-owned session.json, validates protocol v1 and rejects pipe
// endpoints outside the reserved \\.\pipe\foobaka-next-* namespace.
[[nodiscard]] SessionInfo discover_session(
    const std::filesystem::path& session_file);

}  // namespace foobaka::bridge
