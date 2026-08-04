#pragma once

#include <cstdint>
#include <filesystem>
#include <span>
#include <string>

namespace phoobarium::bridge {

struct SessionInfo {
  std::uint32_t protocol_version{2};
  std::uint32_t process_id{};
  std::string session_id;
  std::string endpoint;
  std::string token;
  std::string app_version;
  std::string backend_instance_id;
  std::string mode;
  std::string created_at_utc;
  std::string expires_at_utc;
};

[[nodiscard]] std::filesystem::path default_run_directory();
[[nodiscard]] std::filesystem::path default_session_file();

// Reads the Tauri-owned session.json, validates protocol v2 and rejects pipe
// endpoints outside the reserved \\.\pipe\phoobarium-next-* namespace.
[[nodiscard]] SessionInfo discover_session(
    const std::filesystem::path& session_file);

}  // namespace phoobarium::bridge
