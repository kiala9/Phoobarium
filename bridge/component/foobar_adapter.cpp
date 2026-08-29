#include "foobar_adapter.hpp"
#include "foo_phoobarium_bridge/session.hpp"

#include <winsock2.h>
#include <windows.h>
#include <mmsystem.h>
#include <objidl.h>

#include <foobar2000/SDK/foobar2000.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
#include <memory>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#ifndef PHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER
#define PHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER 0
#endif

#ifndef PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
#define PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER 0
#endif

#ifndef PHOOBARIUM_SDK_ENABLE_ARTWORK_ADAPTER
#define PHOOBARIUM_SDK_ENABLE_ARTWORK_ADAPTER 0
#endif

#ifndef PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
#define PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER 0
#endif

#ifndef PHOOBARIUM_SDK_ENABLE_PLAYLIST_ADAPTER
#define PHOOBARIUM_SDK_ENABLE_PLAYLIST_ADAPTER 0
#endif

namespace phoobarium::bridge::component {
namespace {

void append_adapter_diagnostic(std::string_view message) noexcept {
  try {
    constexpr std::uintmax_t kMaximumDiagnosticBytes = 256 * 1024;
    constexpr std::size_t kMaximumDiagnosticLine = 512;
    const auto path = default_run_directory() / "bridge.log";
    std::error_code size_error;
    const auto current_size = std::filesystem::file_size(path, size_error);
    const auto mode = !size_error && current_size >= kMaximumDiagnosticBytes
                          ? std::ios::binary | std::ios::trunc
                          : std::ios::binary | std::ios::app;
    std::ofstream output(path, mode);
    std::string safe_line;
    safe_line.reserve(std::min(message.size(), kMaximumDiagnosticLine));
    for (const auto character : message) {
      if (safe_line.size() >= kMaximumDiagnosticLine) break;
      safe_line.push_back(character == '\r' || character == '\n' ? ' ' : character);
    }
    output << safe_line << '\n';
  } catch (...) {
  }
}

[[nodiscard]] bool is_valid_json_fragment(std::string_view value) noexcept {
  try {
    // Reuse the protocol envelope validator so adapter-generated fragments are
    // checked before they reach IBridgeHost::respond().
    static_cast<void>(make_response("audio-json-validation", value));
    return true;
  } catch (...) {
    return false;
  }
}

[[nodiscard]] std::string validated_audio_fragment(
    std::string_view label, std::string value, std::string_view fallback) {
  if (is_valid_json_fragment(value)) {
    return value;
  }
  append_adapter_diagnostic(
      "audio settings generated invalid JSON for " + std::string(label) +
      "; using a safe fallback");
  return std::string(fallback);
}

class AudioApplyError final : public std::runtime_error {
 public:
  AudioApplyError(ErrorCode code, std::string message)
      : std::runtime_error(std::move(message)), code_(code) {}

  [[nodiscard]] ErrorCode code() const noexcept { return code_; }

 private:
  ErrorCode code_;
};

class LambdaMainThreadCallback : public main_thread_callback {
 public:
  explicit LambdaMainThreadCallback(std::function<void()> operation)
      : operation_(std::move(operation)) {}

  void callback_run() override {
    if (operation_) {
      operation_();
    }
  }

 private:
  std::function<void()> operation_;
};

using LocationsComplete = std::function<void(metadb_handle_list_cref)>;

struct ResolvedLocation {
  std::string path;
  std::uint32_t subsong{};
};

void resolve_paths_async(
    const std::vector<std::string>& paths, LocationsComplete complete,
    std::function<void()> aborted) {
  auto resolved = std::make_shared<std::vector<ResolvedLocation>>();
  fb2k::splitTask(
      [paths, resolved, complete = std::move(complete),
       aborted = std::move(aborted)]() mutable {
        bool was_aborted = false;
        auto& abort = fb2k::mainAborter();
        try {
          for (const auto& source_path : paths) {
            abort.check();
            try {
              pfc::string8 canonical_path;
              filesystem::g_get_canonical_path(
                  source_path.c_str(), canonical_path);
              input_info_reader::ptr reader;
              input_entry::g_open_for_info_read(
                  reader, file::ptr{}, canonical_path.c_str(), abort);
              const auto count = reader->get_subsong_count();
              for (t_uint32 index = 0; index < count; ++index) {
                abort.check();
                resolved->push_back(ResolvedLocation{
                    canonical_path.c_str(), reader->get_subsong(index)});
              }
            } catch (const exception_aborted&) {
              throw;
            } catch (const exception_io_unsupported_format&) {
              // Ignore unsupported candidates, matching the former incoming
              // item filter behavior without invoking its progress UI.
            } catch (const std::exception&) {
              append_adapter_diagnostic(
                  "headless path resolution skipped an unreadable path");
            } catch (...) {
              append_adapter_diagnostic(
                  "headless path resolution skipped an unreadable path");
            }
          }
        } catch (const exception_aborted&) {
          was_aborted = true;
        }

        fb2k::inMainThread(
            [resolved, complete = std::move(complete),
             aborted = std::move(aborted), was_aborted]() mutable {
              if (was_aborted) {
                if (aborted) {
                  aborted();
                }
                return;
              }
              metadb_handle_list items;
              static_api_ptr_t<metadb> database;
              for (const auto& location : *resolved) {
                metadb_handle_ptr handle;
                database->handle_create(
                    handle,
                    make_playable_location(
                        location.path.c_str(), location.subsong));
                items.add_item(handle);
              }
              if (complete) {
                complete(items);
              }
            });
      });
}

[[nodiscard]] std::string json_number(double value) {
  if (!std::isfinite(value)) {
    return "null";
  }
  std::array<char, 64> buffer{};
  const auto converted = std::to_chars(
      buffer.data(), buffer.data() + buffer.size(), value,
      std::chars_format::general);
  if (converted.ec != std::errc{}) {
    return "null";
  }
  return {buffer.data(), converted.ptr};
}

[[nodiscard]] std::string base64_encode(std::span<const std::byte> bytes) {
  static constexpr std::string_view alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string output;
  output.reserve(((bytes.size() + 2U) / 3U) * 4U);
  for (std::size_t index = 0; index < bytes.size(); index += 3U) {
    const auto first = std::to_integer<std::uint8_t>(bytes[index]);
    const auto second = index + 1U < bytes.size()
                            ? std::to_integer<std::uint8_t>(bytes[index + 1U])
                            : 0U;
    const auto third = index + 2U < bytes.size()
                           ? std::to_integer<std::uint8_t>(bytes[index + 2U])
                           : 0U;
    const auto value = (static_cast<std::uint32_t>(first) << 16U) |
                       (static_cast<std::uint32_t>(second) << 8U) |
                       static_cast<std::uint32_t>(third);
    output.push_back(alphabet[(value >> 18U) & 0x3fU]);
    output.push_back(alphabet[(value >> 12U) & 0x3fU]);
    output.push_back(index + 1U < bytes.size()
                         ? alphabet[(value >> 6U) & 0x3fU]
                         : '=');
    output.push_back(index + 2U < bytes.size() ? alphabet[value & 0x3fU] : '=');
  }
  return output;
}

[[nodiscard]] std::optional<std::vector<std::byte>> base64_decode(
    std::string_view encoded) {
  static constexpr std::string_view alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (encoded.empty()) {
    return std::vector<std::byte>{};
  }
  if (encoded.size() % 4 != 0) {
    return std::nullopt;
  }
  std::vector<std::byte> output;
  output.reserve((encoded.size() / 4) * 3);
  for (std::size_t index = 0; index < encoded.size(); index += 4) {
    std::uint32_t value = 0;
    unsigned padding = 0;
    for (std::size_t part = 0; part < 4; ++part) {
      const auto character = encoded[index + part];
      if (character == '=') {
        ++padding;
        value <<= 6U;
        continue;
      }
      const auto position = alphabet.find(character);
      if (position == std::string_view::npos || padding != 0) {
        return std::nullopt;
      }
      value = (value << 6U) | static_cast<std::uint32_t>(position);
    }
    output.push_back(static_cast<std::byte>((value >> 16U) & 0xffU));
    if (padding < 2) {
      output.push_back(static_cast<std::byte>((value >> 8U) & 0xffU));
    }
    if (padding == 0) {
      output.push_back(static_cast<std::byte>(value & 0xffU));
    } else if (padding > 2) {
      return std::nullopt;
    }
  }
  return output;
}

[[nodiscard]] std::string guid_json(const GUID& value) {
  wchar_t buffer[64]{};
  const auto length = StringFromGUID2(value, buffer, static_cast<int>(std::size(buffer)));
  if (length <= 1) {
    return "null";
  }
  std::string utf8;
  utf8.reserve(static_cast<std::size_t>(length));
  for (int index = 0; index < length - 1; ++index) {
    const auto codepoint = static_cast<unsigned>(buffer[index]);
    if (codepoint <= 0x7fU) {
      utf8.push_back(static_cast<char>(codepoint));
    } else {
      // GUID strings are ASCII; retain a safe replacement if the SDK ever
      // returns an unexpected wide character.
      utf8.push_back('?');
    }
  }
  return "\"" + utf8 + "\"";
}

[[nodiscard]] std::optional<GUID> parse_guid(std::string_view value) {
  if (value.empty() || value == "null") {
    return std::nullopt;
  }
  std::wstring wide;
  wide.reserve(value.size());
  for (const auto character : value) {
    wide.push_back(static_cast<wchar_t>(static_cast<unsigned char>(character)));
  }
  GUID parsed{};
  if (CLSIDFromString(wide.c_str(), &parsed) != S_OK) {
    return std::nullopt;
  }
  return parsed;
}

[[nodiscard]] std::string nullable_guid_json(const GUID& value) {
  return guid_json(value);
}

[[nodiscard]] std::string guid_text(const GUID& value) {
  const auto encoded = guid_json(value);
  if (encoded.size() >= 2 && encoded.front() == '"' && encoded.back() == '"') {
    return encoded.substr(1, encoded.size() - 2);
  }
  return encoded;
}

[[nodiscard]] std::vector<std::string_view> object_array_values(
    std::string_view json) {
  std::vector<std::string_view> values;
  if (json.size() < 2 || json.front() != '[' || json.back() != ']') {
    return values;
  }
  std::size_t cursor = 1;
  while (cursor + 1 < json.size()) {
    while (cursor + 1 < json.size() &&
           (json[cursor] == ' ' || json[cursor] == '\t' ||
            json[cursor] == '\r' || json[cursor] == '\n' ||
            json[cursor] == ',')) {
      ++cursor;
    }
    if (cursor + 1 >= json.size() || json[cursor] == ']') {
      break;
    }
    if (json[cursor] != '{') {
      return {};
    }
    const auto begin = cursor;
    std::size_t depth = 0;
    bool in_string = false;
    bool escaped = false;
    for (; cursor < json.size(); ++cursor) {
      const auto value = json[cursor];
      if (in_string) {
        if (escaped) {
          escaped = false;
        } else if (value == '\\') {
          escaped = true;
        } else if (value == '"') {
          in_string = false;
        }
        continue;
      }
      if (value == '"') {
        in_string = true;
      } else if (value == '{') {
        ++depth;
      } else if (value == '}') {
        if (depth == 0) {
          return {};
        }
        --depth;
        if (depth == 0) {
          ++cursor;
          break;
        }
      }
    }
    if (depth != 0 || cursor <= begin) {
      return {};
    }
    values.push_back(json.substr(begin, cursor - begin));
  }
  return values;
}

[[nodiscard]] std::optional<double> number_param(
    std::string_view json, std::string_view name) {
  const std::string needle = "\"" + std::string(name) + "\"";
  auto position = json.find(needle);
  if (position == std::string_view::npos) {
    return std::nullopt;
  }
  position = json.find(':', position + needle.size());
  if (position == std::string_view::npos) {
    return std::nullopt;
  }
  ++position;
  while (position < json.size() &&
         (json[position] == ' ' || json[position] == '\t' ||
          json[position] == '\r' || json[position] == '\n')) {
    ++position;
  }
  auto end_position = position;
  while (end_position < json.size() && json[end_position] != ',' &&
         json[end_position] != '}' && json[end_position] != ']' &&
         json[end_position] != ' ' && json[end_position] != '\t' &&
         json[end_position] != '\r' && json[end_position] != '\n') {
    ++end_position;
  }
  double value{};
  const auto converted = std::from_chars(
      json.data() + position, json.data() + end_position, value,
      std::chars_format::general);
  if (converted.ec != std::errc{} ||
      converted.ptr != json.data() + end_position || !std::isfinite(value)) {
    return std::nullopt;
  }
  return value;
}

void append_utf8(std::string& output, std::uint32_t codepoint) {
  if (codepoint <= 0x7f) {
    output.push_back(static_cast<char>(codepoint));
  } else if (codepoint <= 0x7ff) {
    output.push_back(static_cast<char>(0xc0 | (codepoint >> 6)));
    output.push_back(static_cast<char>(0x80 | (codepoint & 0x3f)));
  } else {
    output.push_back(static_cast<char>(0xe0 | (codepoint >> 12)));
    output.push_back(static_cast<char>(0x80 | ((codepoint >> 6) & 0x3f)));
    output.push_back(static_cast<char>(0x80 | (codepoint & 0x3f)));
  }
}

[[nodiscard]] std::optional<std::pair<std::string, std::size_t>>
decode_json_string(std::string_view json, std::size_t position) {
  if (position >= json.size() || json[position] != '"') {
    return std::nullopt;
  }
  std::string output;
  for (std::size_t index = position + 1; index < json.size(); ++index) {
    const auto value = json[index];
    if (value == '"') {
      return std::pair{std::move(output), index + 1};
    }
    if (value != '\\') {
      output.push_back(value);
      continue;
    }
    if (++index >= json.size()) {
      return std::nullopt;
    }
    switch (json[index]) {
      case '"':
      case '\\':
      case '/':
        output.push_back(json[index]);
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
        if (index + 4 >= json.size()) {
          return std::nullopt;
        }
        std::uint32_t codepoint{};
        const auto parsed = std::from_chars(
            json.data() + index + 1, json.data() + index + 5, codepoint, 16);
        if (parsed.ec != std::errc{} ||
            parsed.ptr != json.data() + index + 5) {
          return std::nullopt;
        }
        append_utf8(output, codepoint);
        index += 4;
        break;
      }
      default:
        return std::nullopt;
    }
  }
  return std::nullopt;
}

[[nodiscard]] std::size_t skip_json_whitespace(
    std::string_view json, std::size_t position) noexcept {
  while (position < json.size() &&
         (json[position] == ' ' || json[position] == '\t' ||
          json[position] == '\r' || json[position] == '\n')) {
    ++position;
  }
  return position;
}

[[nodiscard]] std::optional<std::size_t> json_value_end(
    std::string_view json, std::size_t begin) {
  begin = skip_json_whitespace(json, begin);
  if (begin >= json.size()) {
    return std::nullopt;
  }
  if (json[begin] == '"') {
    const auto parsed = decode_json_string(json, begin);
    return parsed ? std::optional<std::size_t>{parsed->second} : std::nullopt;
  }
  if (json[begin] == '{' || json[begin] == '[') {
    std::size_t depth = 0;
    bool in_string = false;
    bool escaped = false;
    for (std::size_t cursor = begin; cursor < json.size(); ++cursor) {
      const auto value = json[cursor];
      if (in_string) {
        if (escaped) {
          escaped = false;
        } else if (value == '\\') {
          escaped = true;
        } else if (value == '"') {
          in_string = false;
        }
        continue;
      }
      if (value == '"') {
        in_string = true;
      } else if (value == '{' || value == '[') {
        ++depth;
      } else if (value == '}' || value == ']') {
        if (depth == 0) {
          return std::nullopt;
        }
        --depth;
        if (depth == 0) {
          return cursor + 1;
        }
      }
    }
    return std::nullopt;
  }

  auto cursor = begin;
  while (cursor < json.size() && json[cursor] != ',' &&
         json[cursor] != '}' && json[cursor] != ']') {
    ++cursor;
  }
  auto end = cursor;
  while (end > begin &&
         (json[end - 1] == ' ' || json[end - 1] == '\t' ||
          json[end - 1] == '\r' || json[end - 1] == '\n')) {
    --end;
  }
  return end > begin ? std::optional<std::size_t>{end} : std::nullopt;
}

// Resolve only a direct property of the supplied JSON object. A recursive text
// search is unsafe here: for example an Output group's nested Advanced metadata
// can contain `"group":"playback"` without the request supplying a Playback
// group at all.
[[nodiscard]] std::optional<std::size_t> named_value_position(
    std::string_view json, std::string_view name) {
  auto position = skip_json_whitespace(json, 0);
  if (position >= json.size() || json[position] != '{') {
    return std::nullopt;
  }
  ++position;
  while (position < json.size()) {
    position = skip_json_whitespace(json, position);
    if (position >= json.size() || json[position] == '}') {
      return std::nullopt;
    }
    const auto key = decode_json_string(json, position);
    if (!key) {
      return std::nullopt;
    }
    position = skip_json_whitespace(json, key->second);
    if (position >= json.size() || json[position] != ':') {
      return std::nullopt;
    }
    const auto value_position = skip_json_whitespace(json, position + 1);
    const auto value_end = json_value_end(json, value_position);
    if (!value_end) {
      return std::nullopt;
    }
    if (key->first == name) {
      return value_position;
    }
    position = skip_json_whitespace(json, *value_end);
    if (position < json.size() && json[position] == ',') {
      ++position;
      continue;
    }
    if (position < json.size() && json[position] == '}') {
      return std::nullopt;
    }
    return std::nullopt;
  }
  return std::nullopt;
}

// Returns the complete JSON value beginning at a named property. The bridge
// deliberately avoids a third-party JSON dependency, so this scanner handles
// nested objects/arrays and quoted strings while keeping the SDK component
// self-contained.
[[nodiscard]] std::optional<std::string_view> raw_value_param(
    std::string_view json, std::string_view name) {
  const auto start = named_value_position(json, name);
  if (!start || *start >= json.size()) {
    return std::nullopt;
  }
  const auto begin = *start;
  const auto end = json_value_end(json, begin);
  return end && *end > begin
             ? std::optional<std::string_view>{json.substr(begin, *end - begin)}
             : std::nullopt;
}

[[nodiscard]] bool boolean_param(
    std::string_view json, std::string_view name, bool fallback = false) {
  const auto value = raw_value_param(json, name);
  if (!value) {
    return fallback;
  }
  if (*value == "true") {
    return true;
  }
  if (*value == "false") {
    return false;
  }
  return fallback;
}

[[nodiscard]] std::optional<std::string> string_param(
    std::string_view json, std::string_view name) {
  const auto position = named_value_position(json, name);
  if (!position) {
    return std::nullopt;
  }
  const auto parsed = decode_json_string(json, *position);
  return parsed ? std::optional<std::string>{std::move(parsed->first)}
                : std::nullopt;
}

[[nodiscard]] std::optional<bool> boolean_value_param(
    std::string_view json, std::string_view name) {
  const auto raw = raw_value_param(json, name);
  if (!raw) {
    return std::nullopt;
  }
  if (*raw == "true") {
    return true;
  }
  if (*raw == "false") {
    return false;
  }
  const auto value = string_param(json, name);
  if (!value) {
    return std::nullopt;
  }
  if (*value == "true" || *value == "on" || *value == "yes" ||
      *value == "enabled" || *value == "triangular" || *value == "1") {
    return true;
  }
  if (*value == "false" || *value == "off" || *value == "no" ||
      *value == "disabled" || *value == "none" || *value == "0") {
    return false;
  }
  return std::nullopt;
}

// The normalized frontend keeps bit depth as a user-facing string when it
// comes from a <select> (for example, "32" or "32-bit float"). Accept both
// that representation and the numeric wire form exposed by the SDK.
[[nodiscard]] std::optional<double> number_or_string_param(
    std::string_view json, std::string_view name) {
  if (const auto number = number_param(json, name)) {
    return number;
  }
  const auto value = string_param(json, name);
  if (!value) {
    return std::nullopt;
  }
  const auto first_digit = value->find_first_of("0123456789");
  if (first_digit == std::string::npos) {
    return std::nullopt;
  }
  const auto begin = value->data() + first_digit;
  const auto end = value->data() + value->size();
  std::uint32_t parsed{};
  const auto converted = std::from_chars(begin, end, parsed);
  if (converted.ec != std::errc{}) {
    return std::nullopt;
  }
  return static_cast<double>(parsed);
}

[[nodiscard]] std::optional<std::vector<std::string>> string_array_param(
    std::string_view json, std::string_view name) {
  const auto start = named_value_position(json, name);
  if (!start || *start >= json.size() || json[*start] != '[') {
    return std::nullopt;
  }
  std::vector<std::string> output;
  auto position = *start + 1;
  while (position < json.size()) {
    while (position < json.size() &&
           (json[position] == ' ' || json[position] == '\t' ||
            json[position] == '\r' || json[position] == '\n')) {
      ++position;
    }
    if (position < json.size() && json[position] == ']') {
      return output;
    }
    const auto parsed = decode_json_string(json, position);
    if (!parsed) {
      return std::nullopt;
    }
    output.push_back(std::move(parsed->first));
    if (output.size() > 1000) {
      return std::nullopt;
    }
    position = parsed->second;
    while (position < json.size() &&
           (json[position] == ' ' || json[position] == '\t' ||
            json[position] == '\r' || json[position] == '\n')) {
      ++position;
    }
    if (position < json.size() && json[position] == ',') {
      ++position;
    } else if (position >= json.size() || json[position] != ']') {
      return std::nullopt;
    }
  }
  return std::nullopt;
}

[[nodiscard]] std::optional<std::vector<std::size_t>> integer_array_param(
    std::string_view json, std::string_view name, std::size_t maximum) {
  const auto start = named_value_position(json, name);
  if (!start || *start >= json.size() || json[*start] != '[') {
    return std::nullopt;
  }
  std::vector<std::size_t> output;
  auto position = *start + 1;
  while (position < json.size()) {
    while (position < json.size() &&
           (json[position] == ' ' || json[position] == '\t' ||
            json[position] == '\r' || json[position] == '\n')) {
      ++position;
    }
    if (position < json.size() && json[position] == ']') {
      return output;
    }
    auto end = position;
    while (end < json.size() && json[end] >= '0' && json[end] <= '9') {
      ++end;
    }
    std::size_t value{};
    const auto parsed =
        std::from_chars(json.data() + position, json.data() + end, value);
    if (parsed.ec != std::errc{} || parsed.ptr != json.data() + end ||
        value > maximum) {
      return std::nullopt;
    }
    output.push_back(value);
    if (output.size() > 1000) {
      return std::nullopt;
    }
    position = end;
    while (position < json.size() &&
           (json[position] == ' ' || json[position] == '\t' ||
            json[position] == '\r' || json[position] == '\n')) {
      ++position;
    }
    if (position < json.size() && json[position] == ',') {
      ++position;
    } else if (position >= json.size() || json[position] != ']') {
      return std::nullopt;
    }
  }
  return std::nullopt;
}

[[nodiscard]] std::optional<std::vector<double>> number_array_param(
    std::string_view json, std::string_view name, std::size_t maximum_count) {
  const auto raw = raw_value_param(json, name);
  if (!raw || raw->size() < 2 || raw->front() != '[' || raw->back() != ']') {
    return std::nullopt;
  }
  std::vector<double> output;
  auto position = std::size_t{1};
  while (position + 1 < raw->size()) {
    while (position + 1 < raw->size() &&
           ((*raw)[position] == ' ' || (*raw)[position] == '\t' ||
            (*raw)[position] == '\r' || (*raw)[position] == '\n' ||
            (*raw)[position] == ',')) {
      ++position;
    }
    if (position + 1 >= raw->size() || (*raw)[position] == ']') {
      break;
    }
    auto end = position;
    while (end < raw->size() && (*raw)[end] != ',' && (*raw)[end] != ']' &&
           (*raw)[end] != ' ' && (*raw)[end] != '\t' &&
           (*raw)[end] != '\r' && (*raw)[end] != '\n') {
      ++end;
    }
    double value{};
    const auto parsed = std::from_chars(
        raw->data() + position, raw->data() + end, value,
        std::chars_format::general);
    if (parsed.ec != std::errc{} || parsed.ptr != raw->data() + end ||
        !std::isfinite(value)) {
      return std::nullopt;
    }
    output.push_back(value);
    if (output.size() > maximum_count) {
      return std::nullopt;
    }
    position = end;
  }
  return output;
}

[[nodiscard]] std::size_t integer_param(
    std::string_view json, std::string_view name, std::size_t fallback,
    std::size_t maximum) {
  const auto value = number_param(json, name);
  if (!value || *value < 0 || std::floor(*value) != *value ||
      *value > static_cast<double>(maximum)) {
    return fallback;
  }
  return static_cast<std::size_t>(*value);
}

[[nodiscard]] std::optional<std::size_t> optional_integer_param(
    std::string_view json, std::string_view name, std::size_t maximum) {
  const auto value = number_param(json, name);
  if (!value || *value < 0 || std::floor(*value) != *value ||
      *value > static_cast<double>(maximum)) {
    return std::nullopt;
  }
  return static_cast<std::size_t>(*value);
}

constexpr std::string_view kPlaybackPlaylistName = "Foobaka Playback";
constexpr std::size_t kMaximumQueueItems = 1'000'000;

[[nodiscard]] std::string playback_order_item_json(
    const GUID& id, std::string_view name) {
  return "{\"id\":" + guid_json(id) + ",\"name\":\"" +
         escape_json_string(name) + "\"}";
}

[[nodiscard]] std::string ascii_lower(std::string_view value) {
  std::string lowered(value);
  std::transform(
      lowered.begin(), lowered.end(), lowered.begin(), [](unsigned char byte) {
        return byte >= 'A' && byte <= 'Z' ? static_cast<char>(byte + ('a' - 'A'))
                                         : static_cast<char>(byte);
      });
  return lowered;
}

constexpr std::int64_t kFadingMinimumMs = 0;
constexpr std::int64_t kFadingMaximumMs = 10'000;
constexpr std::int64_t kFadingStepMs = 10;
constexpr std::int64_t kFadingDefaultMs = 100;
constexpr std::int64_t kOutputBufferMinimumMs = 50;
constexpr std::int64_t kOutputBufferMaximumMs = 30'000;
constexpr std::int64_t kOutputBufferStepMs = 10;

[[nodiscard]] bool pinned_audio_host();

// foobar2000 2.25.10 configStore allowlist, established against a disposable
// profile by changing each native Output/Fading field with a unique delta and
// comparing the SDK-visible configStore values. Never use these keys on an
// unpinned host version.
constexpr std::array<std::string_view, 6> kFadingConfigKeys = {
    "cfg_var.9716970A-4B80-4253-A976-20A9049A24AF",  // pause/stop in
    "cfg_var.C7D425BF-79B2-4560-A793-2CB97DE80D3C",  // pause/stop out
    "cfg_var.0562FB7A-E1D8-49ED-B772-289B32254B2F",  // seek in
    "cfg_var.F17C1E6A-26C7-4C25-96BF-AC589849A351",  // seek out
    "cfg_var.695EA866-32EC-48F1-9DE6-97CCC02EDD69",  // track change in
    "cfg_var.C7C46CC5-C926-436B-B1D7-DF35893AD9C4",  // track change out
};

// foobar2000 2.25.10 Networking allowlist, established against a disposable
// profile with one-field-at-a-time native Preferences changes. The proxy
// address is deliberately never serialized through the Bridge: it can contain
// credentials, so Phoobarium only reports whether a non-empty value exists.
constexpr std::string_view kNetworkProxyModeConfigKey =
    "cfg_var.2E0D3BBF-AA33-4455-8881-BF90D55A7128";
constexpr std::string_view kNetworkProxyAddressConfigKey =
    "cfg_var.39B672B5-5B5C-46F7-9F66-40DE129513B4";
constexpr std::string_view kNetworkRadioSongTitlesConfigKey =
    "network.http.meta.enabled";
constexpr std::int64_t kNetworkProxyNone = 0;
constexpr std::int64_t kNetworkProxyManual = 1;
constexpr std::int64_t kNetworkProxySystem = 2;

struct NetworkCoreConfig {
  std::int64_t proxy_mode{kNetworkProxySystem};
  bool radio_song_titles{true};
  bool manual_proxy_address_configured{false};

  [[nodiscard]] bool operator==(const NetworkCoreConfig&) const = default;
};

struct FadingTimingsConfig {
  std::array<std::int64_t, 6> values{};
};

[[nodiscard]] bool valid_fading_duration(std::int64_t value) noexcept {
  return value >= kFadingMinimumMs && value <= kFadingMaximumMs &&
         value % kFadingStepMs == 0;
}

[[nodiscard]] std::string json_string_value(std::string_view value);

[[nodiscard]] FadingTimingsConfig read_fading_timings() {
  static_api_ptr_t<fb2k::configStore> store;
  FadingTimingsConfig result;
  for (std::size_t index = 0; index < kFadingConfigKeys.size(); ++index) {
    result.values[index] = store->getConfigInt(
        std::string(kFadingConfigKeys[index]).c_str(), kFadingDefaultMs);
  }
  return result;
}

void write_fading_timings(const FadingTimingsConfig& value) {
  static_api_ptr_t<fb2k::configStore> store;
  const auto transaction = store->acquireTransactionScope();
  for (std::size_t index = 0; index < kFadingConfigKeys.size(); ++index) {
    store->setConfigInt(
        std::string(kFadingConfigKeys[index]).c_str(), value.values[index]);
  }
}

[[nodiscard]] bool valid_network_proxy_mode(std::int64_t value) noexcept {
  return value == kNetworkProxyNone || value == kNetworkProxyManual ||
         value == kNetworkProxySystem;
}

[[nodiscard]] NetworkCoreConfig read_network_core_config() {
  static_api_ptr_t<fb2k::configStore> store;
  NetworkCoreConfig result;
  result.proxy_mode = store->getConfigInt(
      std::string(kNetworkProxyModeConfigKey).c_str(), kNetworkProxySystem);
  const auto radio_song_titles = store->getConfigInt(
      std::string(kNetworkRadioSongTitlesConfigKey).c_str(), 1);
  if (!valid_network_proxy_mode(result.proxy_mode) ||
      (radio_song_titles != 0 && radio_song_titles != 1)) {
    throw std::runtime_error(
        "foobar returned an invalid pinned Networking configuration");
  }
  result.radio_song_titles = radio_song_titles != 0;
  const auto proxy_address = store->getConfigString(
      std::string(kNetworkProxyAddressConfigKey).c_str(),
      fb2k::makeString(""));
  result.manual_proxy_address_configured =
      proxy_address.is_valid() && proxy_address->c_str() != nullptr &&
      proxy_address->c_str()[0] != '\0';
  return result;
}

void write_network_core_config(const NetworkCoreConfig& value) {
  if (!valid_network_proxy_mode(value.proxy_mode)) {
    throw std::runtime_error("invalid proxy mode");
  }
  static_api_ptr_t<fb2k::configStore> store;
  const auto transaction = store->acquireTransactionScope();
  store->setConfigInt(
      std::string(kNetworkProxyModeConfigKey).c_str(), value.proxy_mode);
  store->setConfigInt(
      std::string(kNetworkRadioSongTitlesConfigKey).c_str(),
      value.radio_song_titles ? 1 : 0);
}

[[nodiscard]] std::string network_core_json(
    const NetworkCoreConfig& value) {
  const auto mode = value.proxy_mode == kNetworkProxyNone
                        ? "none"
                        : value.proxy_mode == kNetworkProxyManual ? "manual"
                                                                  : "system";
  return
      "\"proxy\":{\"supported\":true,\"mode\":" +
      json_string_value(mode) + ",\"manualAddressConfigured\":" +
      (value.manual_proxy_address_configured ? "true" : "false") +
      "},\"radioSongTitles\":{\"supported\":true,\"enabled\":" +
      (value.radio_song_titles ? "true}" : "false}");
}

[[nodiscard]] std::string fading_timings_json() {
  if (!pinned_audio_host()) {
    return
        "{\"supported\":false,\"reason\":\"Fading timing writes are pinned to foobar2000 2.25.10\"}";
  }
  try {
    const auto timings = read_fading_timings();
    if (!std::all_of(
            timings.values.begin(), timings.values.end(),
            [](const auto value) { return valid_fading_duration(value); })) {
      return
          "{\"supported\":false,\"reason\":\"foobar returned an invalid Fading duration; use the native Output page to repair it\"}";
    }
    return
        "{\"supported\":true,\"constraints\":{\"minMs\":0,\"maxMs\":10000,\"stepMs\":10},"
        "\"pauseStop\":{\"fadeInMs\":" +
        std::to_string(timings.values[0]) + ",\"fadeOutMs\":" +
        std::to_string(timings.values[1]) + "},\"seek\":{\"fadeInMs\":" +
        std::to_string(timings.values[2]) + ",\"fadeOutMs\":" +
        std::to_string(timings.values[3]) +
        "},\"manualTrackChange\":{\"fadeInMs\":" +
        std::to_string(timings.values[4]) + ",\"fadeOutMs\":" +
        std::to_string(timings.values[5]) + "}}";
  } catch (...) {
    return
        "{\"supported\":false,\"reason\":\"foobar configStore did not expose the pinned Fading timing allowlist\"}";
  }
}

[[nodiscard]] std::string json_string_value(std::string_view value) {
  return "\"" + escape_json_string(value) + "\"";
}

[[nodiscard]] std::string string_array_json(
    const std::vector<std::string>& values) {
  std::string result{"["};
  for (std::size_t index = 0; index < values.size(); ++index) {
    if (index != 0) result.push_back(',');
    result += json_string_value(values[index]);
  }
  result.push_back(']');
  return result;
}

struct NativePreferenceNode {
  GUID guid{};
  GUID parent{};
  std::string guid_text;
  std::string parent_text;
  std::string name;
  bool page{false};
  bool hidden{false};
};

[[nodiscard]] std::vector<NativePreferenceNode>
enumerate_native_preference_nodes() {
  std::vector<NativePreferenceNode> nodes;
  for (auto branch : preferences_branch::enumerate()) {
    const auto guid = branch->get_guid();
    const auto parent = branch->get_parent_guid();
    nodes.push_back(NativePreferenceNode{
        guid, parent, guid_text(guid), guid_text(parent),
        branch->get_name() == nullptr ? "" : branch->get_name(), false, false});
  }
  for (auto page : preferences_page::enumerate()) {
    service_ptr_t<preferences_page_v4> page_v4;
    const bool hidden =
        page->service_query_t(page_v4) && page_v4->is_hidden();
    const auto guid = page->get_guid();
    const auto parent = page->get_parent_guid();
    nodes.push_back(NativePreferenceNode{
        guid, parent, guid_text(guid), guid_text(parent),
        page->get_name() == nullptr ? "" : page->get_name(), true, hidden});
  }
  return nodes;
}

[[nodiscard]] bool native_preference_is_hidden(
    const NativePreferenceNode& node,
    const std::vector<NativePreferenceNode>& nodes) {
  if (node.hidden || node.parent == preferences_page::guid_hidden) return true;
  auto parent = node.parent_text;
  std::set<std::string> visited;
  for (std::size_t depth = 0; depth < 32 && !parent.empty(); ++depth) {
    if (!visited.insert(parent).second) break;
    const auto found = std::find_if(
        nodes.begin(), nodes.end(), [&](const NativePreferenceNode& candidate) {
          return candidate.guid_text == parent;
        });
    if (found == nodes.end()) break;
    if (found->hidden || found->parent == preferences_page::guid_hidden) {
      return true;
    }
    parent = found->parent_text;
  }
  return false;
}

[[nodiscard]] std::vector<std::string> native_preference_path(
    const NativePreferenceNode& node,
    const std::vector<NativePreferenceNode>& nodes) {
  std::vector<std::string> reversed{node.name};
  auto parent = node.parent_text;
  std::set<std::string> visited;
  for (std::size_t depth = 0; depth < 32 && !parent.empty(); ++depth) {
    if (!visited.insert(parent).second) break;
    const auto found = std::find_if(
        nodes.begin(), nodes.end(), [&](const NativePreferenceNode& candidate) {
          return candidate.guid_text == parent;
        });
    if (found == nodes.end()) break;
    if (!found->name.empty()) reversed.push_back(found->name);
    parent = found->parent_text;
  }
  std::reverse(reversed.begin(), reversed.end());
  return reversed;
}

[[nodiscard]] bool is_visible_native_preference_page(const GUID& guid) {
  const auto nodes = enumerate_native_preference_nodes();
  const auto found = std::find_if(
      nodes.begin(), nodes.end(), [&](const NativePreferenceNode& candidate) {
        return candidate.page && candidate.guid == guid;
      });
  return found != nodes.end() && !native_preference_is_hidden(*found, nodes);
}

[[nodiscard]] std::string native_preferences_json() {
  const auto nodes = enumerate_native_preference_nodes();
  std::string result{"["};
  bool first = true;
  for (const auto& node : nodes) {
    if (!node.page || native_preference_is_hidden(node, nodes)) continue;
    if (!first) result.push_back(',');
    first = false;
    const auto parent_json =
        node.parent == preferences_page::guid_root
            ? std::string{"null"}
            : json_string_value(node.parent_text);
    result += "{\"guid\":" + json_string_value(node.guid_text) +
              ",\"parentGuid\":" + parent_json + ",\"name\":" +
              json_string_value(node.name) + ",\"path\":" +
              string_array_json(native_preference_path(node, nodes)) + "}";
  }
  result.push_back(']');
  return result;
}

#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
constexpr GUID kFoobarEqualizerGuid = {
    0x82aef845,
    0xdcc3,
    0x4da5,
    {0x9d, 0x80, 0xe9, 0xa9, 0x72, 0xb2, 0x14, 0x0d}};
constexpr std::array<std::string_view, 18> kFoobarEqualizerBands = {
    "55 Hz",  "77 Hz",   "110 Hz", "156 Hz", "220 Hz", "311 Hz",
    "440 Hz", "622 Hz",  "880 Hz", "1.2 kHz", "1.8 kHz", "2.5 kHz",
    "3.5 kHz", "5 kHz",  "7 kHz", "10 kHz", "14 kHz", "20 kHz"};

[[nodiscard]] bool pinned_audio_host() {
  const auto* version = core_version_info::g_get_version_string();
  if (version == nullptr) return false;
  // The 2.25.10 desktop core reports the branded string used in the Bridge
  // hello payload ("foobar2000 v2.25.10"). Keep the unbranded form for SDK
  // harnesses, but reject previews and all other versions exactly.
  const std::string_view reported{version};
  return reported == "foobar2000 v2.25.10" || reported == "2.25.10";
}

[[nodiscard]] std::string restart_requirement_json(t_uint32 flags) {
  if ((flags & preferences_state::needs_restart) != 0) {
    return "\"backend\"";
  }
  if ((flags & preferences_state::needs_restart_playback) != 0) {
    return "\"playback\"";
  }
  return "\"none\"";
}

struct AdvancedNode {
  service_ptr_t<advconfig_entry> service;
  GUID guid{};
  GUID parent{};
  std::string guid_text;
  std::string parent_text;
  std::string name;
  bool branch{false};
};

struct AdvancedEntryJson {
  std::string guid;
  std::string group;
  std::string json;
};

[[nodiscard]] std::vector<std::string> advanced_path(
    const AdvancedNode& node, const std::vector<AdvancedNode>& nodes) {
  std::vector<std::string> reversed;
  reversed.push_back(node.name);
  auto parent = node.parent_text;
  std::set<std::string> visited;
  for (std::size_t depth = 0; depth < 32 && !parent.empty(); ++depth) {
    if (!visited.insert(parent).second) break;
    const auto found = std::find_if(
        nodes.begin(), nodes.end(), [&](const AdvancedNode& candidate) {
          return candidate.guid_text == parent;
        });
    if (found == nodes.end()) break;
    reversed.push_back(found->name);
    parent = found->parent_text;
  }
  std::reverse(reversed.begin(), reversed.end());
  return reversed;
}

[[nodiscard]] bool advanced_path_contains(
    const std::vector<std::string>& path, std::string_view needle) {
  return std::any_of(path.begin(), path.end(), [&](const std::string& part) {
    return ascii_lower(part).find(needle) != std::string::npos;
  });
}

[[nodiscard]] bool sensitive_advanced_path(
    const std::vector<std::string>& path) {
  constexpr std::array<std::string_view, 10> sensitive_terms = {
      "password", "credential", "username", "user name", "authentication",
      "authorization", "bearer", "token", "cookie", "secret"};
  return std::any_of(
      sensitive_terms.begin(), sensitive_terms.end(),
      [&](const auto term) { return advanced_path_contains(path, term); });
}

[[nodiscard]] std::string classify_advanced_entry(
    const AdvancedNode& node, const std::vector<std::string>& path,
    const std::vector<AdvancedNode>& nodes) {
  auto parent = node.parent_text;
  bool under_playback = false;
  bool under_decoding = false;
  std::set<std::string> visited;
  for (std::size_t depth = 0; depth < 32 && !parent.empty(); ++depth) {
    if (!visited.insert(parent).second) break;
    if (parent == guid_text(advconfig_entry::guid_branch_playback)) {
      under_playback = true;
    }
    if (parent == guid_text(advconfig_entry::guid_branch_decoding)) {
      under_decoding = true;
    }
    const auto found = std::find_if(
        nodes.begin(), nodes.end(), [&](const AdvancedNode& candidate) {
          return candidate.guid_text == parent;
        });
    if (found == nodes.end()) break;
    parent = found->parent_text;
  }
  const auto has = [&](std::string_view value) {
    return advanced_path_contains(path, value);
  };
  if (has("network") || has("http") || has("proxy") || has("upnp") ||
      has("remote") || has("reconnect") || has("metadata encoding") ||
      has("https")) {
    return "network";
  }
  if (under_decoding || has("decode") || has("decoder") || has("integrity") ||
      has("seek accuracy")) {
    return "decoding";
  }
  if (has("buffer") || has("read ahead") || has("read-ahead") ||
      has("preload") || has("pre-read") || has("preread")) {
    return "buffering";
  }
  if (has("output") || has("mmcss") || has("priority") || has("power") ||
      has("standby")) {
    return "output";
  }
  if (under_playback || has("playback") || has("shuffle") || has("queue")) {
    return "playback";
  }
  return "advanced";
}

[[nodiscard]] bool relevant_advanced_group(std::string_view group) {
  return group == "playback" || group == "buffering" || group == "decoding" ||
         group == "network" || group == "output";
}

[[nodiscard]] std::string integer_or_string_json(
    std::string_view value, bool integer) {
  if (integer && !value.empty()) {
    std::int64_t parsed{};
    const auto converted = std::from_chars(
        value.data(), value.data() + value.size(), parsed);
    if (converted.ec == std::errc{} &&
        converted.ptr == value.data() + value.size()) {
      return std::to_string(parsed);
    }
  }
  return json_string_value(value);
}

[[nodiscard]] std::vector<AdvancedEntryJson> enumerate_advanced_settings() {
  std::vector<AdvancedNode> nodes;
  for (auto entry : advconfig_entry::enumerate()) {
    pfc::string8 name;
    entry->get_name(name);
    const auto guid = entry->get_guid();
    const auto parent = entry->get_parent();
    nodes.push_back(AdvancedNode{
        entry, guid, parent, guid_text(guid), guid_text(parent), name.c_str(),
        entry->is_branch()});
  }

  const bool pinned = pinned_audio_host();
  std::vector<AdvancedEntryJson> output;
  for (const auto& node : nodes) {
    if (node.branch) continue;
    const auto path = advanced_path(node, nodes);
    if (sensitive_advanced_path(path)) continue;
    const auto group = classify_advanced_entry(node, path, nodes);
    if (!relevant_advanced_group(group)) continue;

    std::string type;
    std::string current;
    std::string default_value;
    bool validated = false;
    bool writable = false;
    t_uint32 preferences_flags = 0;

    service_ptr_t<advconfig_entry_checkbox> checkbox;
    service_ptr_t<advconfig_entry_checkbox_v2> checkbox_v2;
    service_ptr_t<advconfig_entry_string> string_entry;
    service_ptr_t<advconfig_entry_string_v2> string_v2;
    if (node.service->service_query_t(checkbox)) {
      type = "boolean";
      current = checkbox->get_state() ? "true" : "false";
      default_value = checkbox->get_default_state_() ? "true" : "false";
      validated = true;
      writable = pinned;
      if (node.service->service_query_t(checkbox_v2)) {
        default_value = checkbox_v2->get_default_state() ? "true" : "false";
        preferences_flags = checkbox_v2->get_preferences_flags();
      }
    } else if (node.service->service_query_t(string_entry)) {
      const auto flags = string_entry->get_flags();
      type = (flags & advconfig_entry_string::flag_is_integer) != 0
                 ? "integer"
                 : "string";
      pfc::string8 current_text;
      string_entry->get_state(current_text);
      pfc::string8 default_text;
      string_entry->get_default_state_(default_text);
      current = integer_or_string_json(
          current_text.c_str(), type == "integer");
      default_value = integer_or_string_json(
          default_text.c_str(), type == "integer");
      if (node.service->service_query_t(string_v2)) {
        pfc::string8 typed_default;
        string_v2->get_default_state(typed_default);
        default_value = integer_or_string_json(
            typed_default.c_str(), type == "integer");
        validated = true;
        writable = pinned;
        preferences_flags = string_v2->get_preferences_flags();
      }
    } else {
      continue;
    }

    const auto parent_json =
        node.parent == advconfig_entry::guid_root
            ? std::string{"null"}
            : json_string_value(node.parent_text);
    const auto item =
        "{\"guid\":" + json_string_value(node.guid_text) +
        ",\"parentGuid\":" + parent_json + ",\"name\":" +
        json_string_value(node.name) + ",\"path\":" + string_array_json(path) +
        ",\"group\":" + json_string_value(group) + ",\"type\":" +
        json_string_value(type) + ",\"currentValue\":" + current +
        ",\"defaultValue\":" + default_value +
        ",\"validated\":" + (validated ? "true" : "false") +
        ",\"writable\":" + (writable ? "true" : "false") +
        ",\"restartRequired\":" +
        restart_requirement_json(preferences_flags) + "}";
    output.push_back(AdvancedEntryJson{node.guid_text, group, item});
  }
  return output;
}

[[nodiscard]] std::string advanced_entries_json(
    const std::vector<AdvancedEntryJson>& entries,
    std::optional<std::string_view> group = std::nullopt) {
  std::string result{"{\"entries\":["};
  bool first = true;
  for (const auto& entry : entries) {
    if (group && entry.group != *group) continue;
    if (!first) result.push_back(',');
    first = false;
    result += entry.json;
  }
  result += "]}";
  return result;
}

[[nodiscard]] std::string components_json() {
  std::string result{"["};
  bool first = true;
  for (auto component : componentversion::enumerate()) {
    pfc::string8 file;
    pfc::string8 name;
    pfc::string8 version;
    component->get_file_name(file);
    component->get_component_name(name);
    component->get_component_version(version);
    if (!first) result.push_back(',');
    first = false;
    result += "{\"file\":" + json_string_value(file.c_str()) +
              ",\"name\":" + json_string_value(name.c_str()) +
              ",\"version\":" + json_string_value(version.c_str()) +
              ",\"loadStatus\":\"loaded\"}";
  }
  result.push_back(']');
  return result;
}

[[nodiscard]] std::string decoders_json() {
  static_api_ptr_t<input_manager_v3> manager;
  pfc::list_t<input_entry::ptr> enabled_inputs;
  manager->get_enabled_inputs(enabled_inputs);

  struct DecoderInfo {
    GUID guid{};
    GUID preferences_guid{};
    std::string guid_text;
    std::string name;
    std::optional<std::size_t> priority;
    bool low_merit{false};
  };

  std::vector<DecoderInfo> decoders;
  std::set<std::string> seen;
  for (auto input : input_entry::enumerate()) {
    service_ptr_t<input_entry_v2> typed;
    if (!input->service_query_t(typed)) continue;
    const auto guid = typed->get_guid();
    const auto guid_value = guid_text(guid);
    if (!seen.insert(guid_value).second) continue;

    std::optional<std::size_t> priority;
    for (t_size index = 0; index < enabled_inputs.get_count(); ++index) {
      service_ptr_t<input_entry_v2> enabled;
      if (enabled_inputs[index]->service_query_t(enabled) &&
          enabled->get_guid() == guid) {
        priority = static_cast<std::size_t>(index);
        break;
      }
    }
    decoders.push_back(DecoderInfo{
        guid,
        typed->get_preferences_guid(),
        std::move(guid_value),
        typed->get_name() == nullptr ? "" : typed->get_name(),
        priority,
        typed->is_low_merit()});
  }

  std::sort(
      decoders.begin(), decoders.end(),
      [](const DecoderInfo& left, const DecoderInfo& right) {
        if (left.priority && right.priority) return *left.priority < *right.priority;
        if (left.priority.has_value() != right.priority.has_value()) {
          return left.priority.has_value();
        }
        return ascii_lower(left.name) < ascii_lower(right.name);
      });

  std::string result{"["};
  for (std::size_t index = 0; index < decoders.size(); ++index) {
    if (index != 0) result.push_back(',');
    const auto& decoder = decoders[index];
    const bool configurable = decoder.preferences_guid != GUID{};
    result += "{\"guid\":" + json_string_value(decoder.guid_text) +
              ",\"name\":" + json_string_value(decoder.name) +
              ",\"enabled\":" + (decoder.priority ? "true" : "false") +
              ",\"priority\":" +
              (decoder.priority ? std::to_string(*decoder.priority) : "null") +
              ",\"preferencesGuid\":" +
              (configurable ? guid_json(decoder.preferences_guid) : "null") +
              ",\"configurable\":" + (configurable ? "true" : "false") +
              ",\"lowMerit\":" + (decoder.low_merit ? "true" : "false") +
              "}";
  }
  result.push_back(']');
  return result;
}

struct AdvancedMutation {
  std::string guid;
  service_ptr_t<advconfig_entry_checkbox> checkbox;
  service_ptr_t<advconfig_entry_string> string_entry;
  bool old_boolean{false};
  bool new_boolean{false};
  std::string old_string;
  std::string new_string;
  t_uint32 preferences_flags{0};
};

[[nodiscard]] std::string stronger_restart_requirement(
    std::string current, t_uint32 flags) {
  if ((flags & preferences_state::needs_restart) != 0) return "backend";
  if ((flags & preferences_state::needs_restart_playback) != 0 &&
      current != "backend") {
    return "playback";
  }
  return current;
}

[[nodiscard]] std::vector<AdvancedMutation> prepare_advanced_mutations(
    std::string_view settings_json) {
  constexpr std::array<std::string_view, 5> groups = {
      "output", "playback", "buffering", "decoding", "network"};
  std::vector<std::string_view> objects;
  for (const auto group : groups) {
    const auto group_value = raw_value_param(settings_json, group);
    if (!group_value) continue;
    auto entries = raw_value_param(*group_value, "entries");
    if (!entries && group == "output") {
      entries = raw_value_param(*group_value, "advancedEntries");
    }
    if (!entries) continue;
    const auto values = object_array_values(*entries);
    if (entries->size() > 2 && values.empty()) {
      throw AudioApplyError(
          ErrorCode::InvalidParams,
          std::string(group) + ".entries is not a valid object array");
    }
    objects.insert(objects.end(), values.begin(), values.end());
  }
  if (const auto advanced = raw_value_param(settings_json, "advanced")) {
    if (const auto entries = raw_value_param(*advanced, "entries")) {
      const auto values = object_array_values(*entries);
      if (entries->size() > 2 && values.empty()) {
        throw AudioApplyError(
            ErrorCode::InvalidParams,
            "advanced.entries is not a valid object array");
      }
      objects.insert(objects.end(), values.begin(), values.end());
    }
  }
  if (objects.empty()) return {};
  if (!pinned_audio_host()) {
    throw AudioApplyError(
        ErrorCode::UnsupportedVersion,
        "Advanced settings writes are pinned to foobar2000 2.25.10");
  }

  const auto exposed = enumerate_advanced_settings();
  std::set<std::string> seen;
  std::vector<AdvancedMutation> mutations;
  for (const auto object : objects) {
    const auto guid = string_param(object, "guid");
    const auto raw_value = raw_value_param(object, "currentValue");
    if (!guid || !raw_value) {
      throw AudioApplyError(
          ErrorCode::InvalidParams,
          "Advanced setting requires guid and currentValue");
    }
    if (!seen.insert(*guid).second) continue;
    const auto metadata = std::find_if(
        exposed.begin(), exposed.end(), [&](const AdvancedEntryJson& candidate) {
          return candidate.guid == *guid &&
                 candidate.json.find("\"writable\":true") != std::string::npos;
        });
    if (metadata == exposed.end()) {
      throw AudioApplyError(
          ErrorCode::InvalidParams,
          "Advanced setting is outside the supported playback/output/decoding/network allowlist");
    }
    const auto parsed_guid = parse_guid(*guid);
    service_ptr_t<advconfig_entry> entry;
    if (!parsed_guid || !advconfig_entry::g_find(entry, *parsed_guid)) {
      throw AudioApplyError(ErrorCode::NotFound, "Advanced setting GUID was not found");
    }

    AdvancedMutation mutation;
    mutation.guid = *guid;
    service_ptr_t<advconfig_entry_checkbox_v2> checkbox_v2;
    service_ptr_t<advconfig_entry_string_v2> string_v2;
    if (entry->service_query_t(mutation.checkbox)) {
      const auto next = boolean_value_param(object, "currentValue");
      if (!next) {
        throw AudioApplyError(
            ErrorCode::InvalidParams,
            "Advanced boolean setting requires a boolean currentValue");
      }
      mutation.old_boolean = mutation.checkbox->get_state();
      mutation.new_boolean = *next;
      if (entry->service_query_t(checkbox_v2)) {
        mutation.preferences_flags = checkbox_v2->get_preferences_flags();
      }
    } else if (entry->service_query_t(mutation.string_entry)) {
      if (!entry->service_query_t(string_v2)) {
        throw AudioApplyError(
            ErrorCode::InvalidParams,
            "Advanced string setting has no SDK validation contract");
      }
      pfc::string8 old_value;
      mutation.string_entry->get_state(old_value);
      mutation.old_string = old_value.c_str();
      if (raw_value->front() == '"') {
        const auto decoded = string_param(object, "currentValue");
        if (!decoded) {
          throw AudioApplyError(
              ErrorCode::InvalidParams,
              "Advanced string setting contains invalid JSON text");
        }
        mutation.new_string = *decoded;
      } else {
        mutation.new_string = std::string(*raw_value);
      }
      if ((mutation.string_entry->get_flags() &
           advconfig_entry_string::flag_is_integer) != 0) {
        std::int64_t parsed{};
        const auto converted = std::from_chars(
            mutation.new_string.data(),
            mutation.new_string.data() + mutation.new_string.size(), parsed);
        if (converted.ec != std::errc{} ||
            converted.ptr != mutation.new_string.data() + mutation.new_string.size()) {
          throw AudioApplyError(
              ErrorCode::InvalidParams,
              "Advanced integer setting requires an integer currentValue");
        }
      }
      pfc::string8 validated;
      validated = mutation.new_string.c_str();
      string_v2->validate(validated);
      mutation.new_string = validated.c_str();
      mutation.preferences_flags = string_v2->get_preferences_flags();
    } else {
      throw AudioApplyError(
          ErrorCode::InvalidParams,
          "Advanced setting type is not supported by the Bridge");
    }
    const bool changed = mutation.checkbox.is_valid()
                             ? mutation.old_boolean != mutation.new_boolean
                             : mutation.old_string != mutation.new_string;
    if (!changed) continue;
    mutations.push_back(std::move(mutation));
  }
  return mutations;
}

void apply_advanced_mutations(const std::vector<AdvancedMutation>& mutations) {
  for (const auto& mutation : mutations) {
    if (mutation.checkbox.is_valid()) {
      mutation.checkbox->set_state(mutation.new_boolean);
    } else if (mutation.string_entry.is_valid()) {
      mutation.string_entry->set_state(mutation.new_string.c_str());
    }
  }
}

[[nodiscard]] bool rollback_advanced_mutations(
    const std::vector<AdvancedMutation>& mutations) noexcept {
  try {
    for (auto iterator = mutations.rbegin(); iterator != mutations.rend(); ++iterator) {
      if (iterator->checkbox.is_valid()) {
        iterator->checkbox->set_state(iterator->old_boolean);
      } else if (iterator->string_entry.is_valid()) {
        iterator->string_entry->set_state(iterator->old_string.c_str());
      }
    }
    return true;
  } catch (...) {
    return false;
  }
}

[[nodiscard]] bool advanced_mutations_match(
    const std::vector<AdvancedMutation>& mutations) {
  for (const auto& mutation : mutations) {
    if (mutation.checkbox.is_valid() &&
        mutation.checkbox->get_state() != mutation.new_boolean) {
      return false;
    }
    if (mutation.string_entry.is_valid()) {
      pfc::string8 current;
      mutation.string_entry->get_state(current);
      if (std::string_view(current.c_str()) != mutation.new_string) return false;
    }
  }
  return true;
}

[[nodiscard]] bool advanced_mutations_match_preimage(
    const std::vector<AdvancedMutation>& mutations) {
  for (const auto& mutation : mutations) {
    if (mutation.checkbox.is_valid() &&
        mutation.checkbox->get_state() != mutation.old_boolean) {
      return false;
    }
    if (mutation.string_entry.is_valid()) {
      pfc::string8 current;
      mutation.string_entry->get_state(current);
      if (std::string_view(current.c_str()) != mutation.old_string) return false;
    }
  }
  return true;
}

[[nodiscard]] std::optional<std::array<int, 18>> equalizer_bands(
    const dsp_preset& preset) {
  if (preset.get_owner() != kFoobarEqualizerGuid || preset.get_data_size() != 18) {
    return std::nullopt;
  }
  std::array<int, 18> output{};
  const auto* data = static_cast<const unsigned char*>(preset.get_data());
  for (std::size_t index = 0; index < output.size(); ++index) {
    if (data[index] > 40) return std::nullopt;
    output[index] = 20 - static_cast<int>(data[index]);
  }
  return output;
}

[[nodiscard]] std::string equalizer_parameters_json(const dsp_preset& preset) {
  const auto bands = equalizer_bands(preset);
  if (!bands) return "";
  std::string values{"["};
  std::string labels{"["};
  for (std::size_t index = 0; index < bands->size(); ++index) {
    if (index != 0) {
      values.push_back(',');
      labels.push_back(',');
    }
    values += std::to_string((*bands)[index]);
    labels += json_string_value(kFoobarEqualizerBands[index]);
  }
  values.push_back(']');
  labels.push_back(']');
  return ",\"type\":\"equalizer18\",\"equalizerBands\":" + values +
         ",\"params\":{\"type\":\"equalizer18\",\"bands\":" + values +
         ",\"labels\":" + labels + ",\"minimumDb\":-20,\"maximumDb\":20}";
}
#endif

struct PlaybackOrderCompatibility {
  bool shuffle{false};
  std::string_view repeat_mode{"off"};
};

[[nodiscard]] PlaybackOrderCompatibility playback_order_compatibility(
    std::string_view name) {
  const auto lowered = ascii_lower(name);
  PlaybackOrderCompatibility compatibility;
  compatibility.shuffle = lowered.find("shuffle") != std::string::npos ||
                          lowered.find("random") != std::string::npos;
  if (lowered.find("repeat") != std::string::npos) {
    compatibility.repeat_mode =
        lowered.find("track") != std::string::npos ? "one" : "all";
  }
  return compatibility;
}

[[nodiscard]] metadb_handle_list select_resolved_items(
    const std::vector<std::string>& paths,
    const std::vector<std::size_t>& subsongs,
    metadb_handle_list_cref resolved) {
  metadb_handle_list selected;
  for (std::size_t requested = 0; requested < paths.size(); ++requested) {
    for (t_size index = 0; index < resolved.get_count(); ++index) {
      const auto item = resolved[index];
      if (_stricmp(item->get_path(), paths[requested].c_str()) == 0 &&
          item->get_subsong_index() == subsongs[requested]) {
        selected.add_item(item);
        break;
      }
    }
  }
  return selected;
}

[[nodiscard]] metadb_handle_list create_scanned_queue_items(
    const std::vector<std::string>& paths,
    const std::vector<std::size_t>& subsongs) {
  if (paths.size() != subsongs.size()) {
    throw std::invalid_argument("queue paths and subsongs must have equal length");
  }

  metadb_handle_list selected;
  static_api_ptr_t<metadb> database;
  for (std::size_t index = 0; index < paths.size(); ++index) {
    pfc::string8 canonical_path;
    filesystem::g_get_canonical_path(paths[index].c_str(), canonical_path);
    selected.add_item(database->handle_create(
        canonical_path, static_cast<t_uint32>(subsongs[index])));
  }
  return selected;
}

[[nodiscard]] bool same_media_location(
    const metadb_handle_ptr& left, const metadb_handle_ptr& right) {
  return left.is_valid() && right.is_valid() &&
         _stricmp(left->get_path(), right->get_path()) == 0 &&
         left->get_subsong_index() == right->get_subsong_index();
}

[[nodiscard]] bool replace_playback_playlist(
    playlist_manager& playlists, metadb_handle_list_cref replacement,
    t_size& playlist_out) {
  playlist_out = playlists.find_or_create_playlist_unlocked(
      kPlaybackPlaylistName.data(), kPlaybackPlaylistName.size());
  metadb_handle_list previous;
  playlists.playlist_get_all_items(playlist_out, previous);

  // Removing the item that foobar is currently playing severs its playlist
  // cursor even though the decoder keeps running. At natural end foobar then
  // has no trustworthy "next item" and may restart from the active playlist's
  // first row. Preserve the exact live occurrence and rebuild only around it.
  t_size playing_playlist{};
  t_size playing_index{};
  if (playlists.get_playing_item_location(
          &playing_playlist, &playing_index) &&
      playing_playlist == playlist_out && playing_index < previous.get_count()) {
    const auto playing_item = previous[playing_index];
    t_size replacement_index = pfc::infinite_size;
    // Prefer the same queue position. If a track occurs more than once, a
    // plain path lookup would bind the live decoder to the first duplicate and
    // silently change what follows it.
    if (playing_index < replacement.get_count() &&
        same_media_location(playing_item, replacement[playing_index])) {
      replacement_index = playing_index;
    } else {
      t_size previous_occurrence = 0;
      for (t_size index = 0; index < playing_index; ++index) {
        if (same_media_location(playing_item, previous[index])) {
          ++previous_occurrence;
        }
      }
      t_size replacement_occurrence = 0;
      t_size first_match = pfc::infinite_size;
      for (t_size index = 0; index < replacement.get_count(); ++index) {
        if (!same_media_location(playing_item, replacement[index])) {
          continue;
        }
        if (first_match == pfc::infinite_size) {
          first_match = index;
        }
        if (replacement_occurrence == previous_occurrence) {
          replacement_index = index;
          break;
        }
        ++replacement_occurrence;
      }
      if (replacement_index == pfc::infinite_size) {
        replacement_index = first_match;
      }
    }

    if (replacement_index != pfc::infinite_size) {
      // Heartbeat refreshes keep every row through the current item and only
      // replace the future tail. Preserve that stable prefix in place instead
      // of removing/reinserting it around the live decoder. Besides doing less
      // work, this avoids feeding foobar's Random/Shuffle order callbacks a
      // transient one-item playlist, which can reset their next-item cursor and
      // replay the current/first row after repeated refreshes.
      bool stable_prefix = replacement_index == playing_index;
      for (t_size index = 0; stable_prefix && index <= playing_index; ++index) {
        stable_prefix = same_media_location(previous[index], replacement[index]);
      }
      if (stable_prefix) {
        metadb_handle_list previous_suffix;
        metadb_handle_list replacement_suffix;
        for (t_size index = playing_index + 1; index < previous.get_count(); ++index) {
          previous_suffix.add_item(previous[index]);
        }
        for (t_size index = replacement_index + 1;
             index < replacement.get_count(); ++index) {
          replacement_suffix.add_item(replacement[index]);
        }

        const auto restore_previous_suffix = [&]() {
          const auto current_count = playlists.playlist_get_item_count(playlist_out);
          if (current_count > playing_index + 1) {
            pfc::bit_array_bittable remove_new_suffix(current_count);
            for (t_size index = playing_index + 1; index < current_count; ++index) {
              remove_new_suffix.set(index, true);
            }
            static_cast<void>(
                playlists.playlist_remove_items(playlist_out, remove_new_suffix));
          }
          if (previous_suffix.get_count() != 0) {
            static_cast<void>(playlists.playlist_insert_items(
                playlist_out, playing_index + 1, previous_suffix,
                pfc::bit_array_false()));
          }
        };

        if (previous_suffix.get_count() != 0) {
          pfc::bit_array_bittable remove_suffix(previous.get_count());
          for (t_size index = playing_index + 1; index < previous.get_count(); ++index) {
            remove_suffix.set(index, true);
          }
          if (!playlists.playlist_remove_items(playlist_out, remove_suffix) ||
              playlists.playlist_get_item_count(playlist_out) != playing_index + 1) {
            restore_previous_suffix();
            return false;
          }
        }

        if (replacement_suffix.get_count() != 0 &&
            playlists.playlist_insert_items(
                playlist_out, playing_index + 1, replacement_suffix,
                pfc::bit_array_false()) == pfc::infinite_size) {
          restore_previous_suffix();
          return false;
        }
        if (playlists.playlist_get_item_count(playlist_out) !=
            replacement.get_count()) {
          restore_previous_suffix();
          return false;
        }

        playlists.set_playing_playlist(playlist_out);
        return true;
      }

      pfc::bit_array_bittable remove_mask(previous.get_count());
      for (t_size index = 0; index < previous.get_count(); ++index) {
        remove_mask.set(index, index != playing_index);
      }
      if (!playlists.playlist_remove_items(playlist_out, remove_mask) ||
          playlists.playlist_get_item_count(playlist_out) != 1) {
        return false;
      }

      metadb_handle_list prefix;
      metadb_handle_list suffix;
      for (t_size index = 0; index < replacement_index; ++index) {
        prefix.add_item(replacement[index]);
      }
      for (t_size index = replacement_index + 1;
           index < replacement.get_count(); ++index) {
        suffix.add_item(replacement[index]);
      }

      const auto restore_previous = [&]() {
        playlists.playlist_clear(playlist_out);
        if (previous.get_count() != 0) {
          static_cast<void>(playlists.playlist_add_items(
              playlist_out, previous, pfc::bit_array_false()));
        }
      };
      if (prefix.get_count() != 0 &&
          playlists.playlist_insert_items(
              playlist_out, 0, prefix, pfc::bit_array_false()) ==
              pfc::infinite_size) {
        restore_previous();
        return false;
      }
      if (suffix.get_count() != 0 &&
          playlists.playlist_insert_items(
              playlist_out, replacement_index + 1, suffix,
              pfc::bit_array_false()) == pfc::infinite_size) {
        restore_previous();
        return false;
      }
      if (playlists.playlist_get_item_count(playlist_out) !=
          replacement.get_count()) {
        restore_previous();
        return false;
      }

      playlists.set_playing_playlist(playlist_out);
      return true;
    }
  }

  playlists.playlist_clear(playlist_out);
  if (playlists.playlist_get_item_count(playlist_out) != 0) {
    return false;
  }
  if (replacement.get_count() == 0 ||
      playlists.playlist_add_items(
          playlist_out, replacement, pfc::bit_array_false())) {
    playlists.set_playing_playlist(playlist_out);
    return true;
  }

  // find_or_create_playlist_unlocked() prevents a playlist lock race, but keep
  // the old list recoverable if a component vetoes insertion for another
  // reason.
  playlists.playlist_clear(playlist_out);
  if (previous.get_count() != 0) {
    static_cast<void>(playlists.playlist_add_items(
        playlist_out, previous, pfc::bit_array_false()));
  }
  return false;
}

[[nodiscard]] std::string_view metadata_value(
    const file_info& info, const char* name) {
  return info.meta_get_count_by_name(name) > 0
             ? std::string_view(info.meta_get(name, 0))
             : std::string_view{};
}

[[nodiscard]] std::string nullable_integer_metadata(
    const file_info& info, const char* name) {
  const auto value = metadata_value(info, name);
  std::uint32_t parsed{};
  const auto converted =
      std::from_chars(value.data(), value.data() + value.size(), parsed);
  return converted.ec == std::errc{} && converted.ptr != value.data()
             ? std::to_string(parsed)
             : "null";
}

[[nodiscard]] std::string nullable_string_metadata(
    const file_info& info, const char* name) {
  const auto value = metadata_value(info, name);
  return value.empty()
             ? "null"
             : "\"" + escape_json_string(value) + "\"";
}

[[nodiscard]] bool looks_like_synced_lyrics(std::string_view value) {
  for (std::size_t index = 0; index + 4 < value.size(); ++index) {
    if (value[index] != '[') {
      continue;
    }
    auto cursor = index + 1;
    bool have_minutes = false;
    while (cursor < value.size() &&
           value[cursor] >= '0' && value[cursor] <= '9') {
      have_minutes = true;
      ++cursor;
    }
    if (have_minutes && cursor < value.size() && value[cursor] == ':') {
      return true;
    }
  }
  return false;
}

[[nodiscard]] std::string nullable_json_string(std::string_view value) {
  return value.empty()
             ? "null"
             : "\"" + escape_json_string(value) + "\"";
}

[[nodiscard]] std::string complete_track_json(
    std::string_view path, std::uint32_t subsong, const file_info& info,
    double duration_seconds) {
  const auto duration_ms =
      std::isfinite(duration_seconds) && duration_seconds > 0
          ? static_cast<std::uint64_t>(duration_seconds * 1000.0)
          : 0U;
  auto synced_lyrics = metadata_value(info, "LYRICS_SYNCED");
  if (synced_lyrics.empty()) {
    synced_lyrics = metadata_value(info, "SYNCEDLYRICS");
  }
  const auto generic_lyrics = metadata_value(info, "LYRICS");
  if (synced_lyrics.empty() && looks_like_synced_lyrics(generic_lyrics)) {
    synced_lyrics = generic_lyrics;
  }
  auto plain_lyrics = metadata_value(info, "UNSYNCED LYRICS");
  if (plain_lyrics.empty()) {
    plain_lyrics = metadata_value(info, "UNSYNCEDLYRICS");
  }
  if (plain_lyrics.empty() && !looks_like_synced_lyrics(generic_lyrics)) {
    plain_lyrics = generic_lyrics;
  }
  return "{\"id\":\"\",\"title\":\"" +
         escape_json_string(metadata_value(info, "TITLE")) +
         "\",\"artist\":\"" +
         escape_json_string(metadata_value(info, "ARTIST")) +
         "\",\"album\":\"" +
         escape_json_string(metadata_value(info, "ALBUM")) +
         "\",\"durationMs\":" + std::to_string(duration_ms) +
         ",\"path\":\"" + escape_json_string(path) +
         "\",\"subsong\":" + std::to_string(subsong) +
         ",\"artworkUrl\":null,\"trackNumber\":" +
         nullable_integer_metadata(info, "TRACKNUMBER") +
         ",\"discNumber\":" + nullable_integer_metadata(info, "DISCNUMBER") +
         ",\"year\":" + nullable_integer_metadata(info, "DATE") +
         ",\"genre\":" + nullable_string_metadata(info, "GENRE") +
         ",\"embeddedSyncedLyrics\":" + nullable_json_string(synced_lyrics) +
         ",\"embeddedLyrics\":" + nullable_json_string(plain_lyrics) +
         ",\"favorite\":false}";
}

[[nodiscard]] std::string complete_track_json(
    const metadb_handle_ptr& track, double duration_seconds) {
  if (track.is_empty()) {
    return "null";
  }
  const auto info_ref = track->get_info_ref();
  const auto& info = info_ref->info();
  return complete_track_json(
      track->get_path(), track->get_subsong_index(), info, duration_seconds);
}

[[nodiscard]] std::string track_json(const metadb_handle_ptr& track) {
  if (track.is_empty()) {
    return "null";
  }
  return complete_track_json(track, track->get_info_ref()->info().get_length());
}

[[nodiscard]] std::string player_track_json(
    const metadb_handle_ptr& track, double duration_seconds) {
  if (track.is_empty()) {
    return "null";
  }
  return complete_track_json(track, duration_seconds);
}

#if PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
[[nodiscard]] std::string library_delta_json(
    std::string_view operation, metadb_handle_list_cref items) {
  constexpr t_size kPathPreviewLimit = 128;
  std::string json = "{\"operation\":\"" +
                     escape_json_string(operation) + "\",\"count\":" +
                     std::to_string(items.get_count()) + ",\"items\":[";
  const auto count = std::min(items.get_count(), kPathPreviewLimit);
  for (t_size index = 0; index < count; ++index) {
    if (index != 0) {
      json.push_back(',');
    }
    json += track_json(items[index]);
  }
  json += "],\"truncated\":";
  json += items.get_count() > count ? "true}" : "false}";
  return json;
}
#endif

}  // namespace

struct FoobarAdapter::SdkCallbacks {
#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
  class Output final : public output_config_change_callback {
   public:
    explicit Output(FoobarAdapter& owner) : owner_(owner) {}

    void outputConfigChanged() override {
      owner_.on_audio_settings_changed("output");
    }

   private:
    FoobarAdapter& owner_;
  };

  class ReplayGain final : public replaygain_core_settings_notify {
   public:
    explicit ReplayGain(FoobarAdapter& owner) : owner_(owner) {}

    void on_changed(t_replaygain_config const&) override {
      owner_.on_audio_settings_changed("replayGain");
    }

   private:
    FoobarAdapter& owner_;
  };

  class PlaybackOrder final : public playlist_callback_impl_base {
   public:
    explicit PlaybackOrder(FoobarAdapter& owner)
        : playlist_callback_impl_base(flag_on_playback_order_changed),
          owner_(owner) {}

    void on_playback_order_changed(t_size index) override {
      (void)index;
      owner_.on_audio_settings_changed("playbackOrder");
    }

   private:
    FoobarAdapter& owner_;
  };

  std::unique_ptr<Output> output;
  std::unique_ptr<ReplayGain> replay_gain;
  std::unique_ptr<PlaybackOrder> playback_order;
  visualisation_stream::ptr spectrum;
#endif

#if PHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER
  class Playback final : public play_callback_impl_base {
   public:
    explicit Playback(FoobarAdapter& owner)
        : play_callback_impl_base(
              flag_on_playback_starting | flag_on_playback_new_track |
              flag_on_playback_stop | flag_on_playback_seek |
              flag_on_playback_pause),
          owner_(owner) {}

    void on_playback_starting(
        play_control::t_track_command command, bool paused) override {
      owner_.on_playback_state_changed(
          "{\"phase\":\"starting\",\"command\":" +
          std::to_string(static_cast<unsigned>(command)) +
          ",\"paused\":" + (paused ? "true}" : "false}"));
    }

    void on_playback_new_track(metadb_handle_ptr track) override {
      owner_.on_track_changed(track_json(track));
    }

    void on_playback_stop(play_control::t_stop_reason reason) override {
      owner_.on_playback_state_changed(
          "{\"state\":\"stopped\",\"reason\":" +
          std::to_string(static_cast<unsigned>(reason)) + "}");
    }

    void on_playback_seek(double position) override {
      owner_.on_playback_state_changed(
          "{\"state\":\"seeking\",\"positionMs\":" +
          json_number(position * 1000.0) + "}");
    }

    void on_playback_pause(bool paused) override {
      owner_.on_playback_state_changed(
          std::string{"{\"state\":\""} +
          (paused ? "paused\"}" : "playing\"}"));
    }

   private:
    FoobarAdapter& owner_;
  };

  std::unique_ptr<Playback> playback;
#endif

#if PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
  class Library final : public library_callback_dynamic_impl_base {
   public:
    explicit Library(FoobarAdapter& owner) : owner_(owner) {}

    void on_items_added(metadb_handle_list_cref items) override {
      owner_.on_library_changed(library_delta_json("added", items));
    }
    void on_items_removed(metadb_handle_list_cref items) override {
      owner_.on_library_changed(library_delta_json("removed", items));
    }
    void on_items_modified(metadb_handle_list_cref items) override {
      owner_.on_library_changed(library_delta_json("modified", items));
    }

   private:
    FoobarAdapter& owner_;
  };

  std::unique_ptr<Library> library;
#endif
};

struct FoobarAdapter::QueueReplaceStage {
  std::string transaction_id;
  std::uint64_t base_revision{};
  std::size_t total{};
  bool resolution_pending{false};
  metadb_handle_list items;
};

FoobarAdapter::FoobarAdapter() = default;
FoobarAdapter::~FoobarAdapter() = default;

void FoobarAdapter::attach(IBridgeHost& host) {
  {
    std::scoped_lock lock(mutex_);
    host_ = &host;
  }

  // attach() runs during initquit::on_init on foobar's main thread.
  callbacks_ = std::make_unique<SdkCallbacks>();
#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
  try {
    callbacks_->output = std::make_unique<SdkCallbacks::Output>(*this);
    callbacks_->replay_gain = std::make_unique<SdkCallbacks::ReplayGain>(*this);
    callbacks_->playback_order =
        std::make_unique<SdkCallbacks::PlaybackOrder>(*this);
    static_api_ptr_t<output_manager_v2>()->addCallback(callbacks_->output.get());
    static_api_ptr_t<replaygain_manager_v2>()->add_notify(
        callbacks_->replay_gain.get());
  } catch (const std::exception&) {
    append_adapter_diagnostic("audio callback registration failed");
  } catch (...) {
    append_adapter_diagnostic("audio callback registration failed");
  }
#endif
#if PHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER
  callbacks_->playback = std::make_unique<SdkCallbacks::Playback>(*this);
#endif
#if PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
  callbacks_->library = std::make_unique<SdkCallbacks::Library>(*this);
#endif
}

void FoobarAdapter::detach() noexcept {
  // detach() normally runs during initquit::on_quit on foobar's main thread,
  // so dynamic callback helpers unregister before the bridge host is cleared.
#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
  if (callbacks_) {
    try {
      if (callbacks_->output) {
        static_api_ptr_t<output_manager_v2>()->removeCallback(
            callbacks_->output.get());
      }
      if (callbacks_->replay_gain) {
        static_api_ptr_t<replaygain_manager_v2>()->remove_notify(
            callbacks_->replay_gain.get());
      }
    } catch (...) {
      append_adapter_diagnostic("audio callback removal failed");
    }
  }
#endif
  callbacks_.reset();
  queue_replace_stage_.reset();
  std::scoped_lock lock(mutex_);
  host_ = nullptr;
}

void FoobarAdapter::handle_request(RequestEnvelope request) {
  // BridgeRuntime calls this on the dedicated pipe IO thread. Move the owned
  // envelope into a foobar main-thread callback before touching SDK services.
  dispatch_to_foobar_main([this, request = std::move(request)]() mutable {
    handle_on_foobar_main(std::move(request));
  });
}

void FoobarAdapter::handle_on_foobar_main(RequestEnvelope request) {
  if (request.method.starts_with("player.")) {
    handle_playback_request(request);
    return;
  }
  if (request.method.starts_with("library.")) {
    handle_library_request(request);
    return;
  }
  if (request.method.starts_with("media.")) {
    handle_media_request(request);
    return;
  }
  if (request.method.starts_with("artwork.")) {
    handle_artwork_request(request);
    return;
  }
  if (request.method.starts_with("host.")) {
    handle_host_request(request);
    return;
  }
  if (request.method.starts_with("playlist.")) {
    handle_playlist_request(request);
    return;
  }
  if (request.method.starts_with("queue.")) {
    handle_queue_request(request);
    return;
  }
  if (request.method.starts_with("audio.")) {
    handle_audio_request(request);
    return;
  }

  if (auto* bridge = host()) {
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "method is not implemented by the foobar SDK adapter",
        "{\"method\":\"" + escape_json_string(request.method) + "\"}");
  }
}

void FoobarAdapter::handle_playback_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_PLAYBACK_ADAPTER
  try {
    static_api_ptr_t<playback_control> control;
    if (request.method == "player.playTrack") {
      if (queue_replace_stage_) {
        bridge->fail(
            request.id, ErrorCode::Busy,
            "a chunked queue replacement is still active");
        return;
      }
      const auto path = string_param(request.params_json, "path");
      if (!path || path->empty()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.playTrack requires path");
        return;
      }
      const auto subsong = integer_param(
          request.params_json, "subsong", 0,
          std::numeric_limits<std::uint32_t>::max());

      const auto queue_revision_value =
          raw_value_param(request.params_json, "queueRevision");
      const auto queue_index_value =
          raw_value_param(request.params_json, "queueIndex");
      if (queue_revision_value.has_value() != queue_index_value.has_value()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "queueRevision and queueIndex must be supplied together");
        return;
      }
      if (queue_revision_value && queue_index_value) {
        const auto queue_revision = optional_integer_param(
            request.params_json, "queueRevision",
            std::numeric_limits<std::size_t>::max());
        const auto queue_index = optional_integer_param(
            request.params_json, "queueIndex", kMaximumQueueItems);
        if (!queue_revision || !queue_index) {
          bridge->fail(
              request.id, ErrorCode::InvalidParams,
              "queueRevision and queueIndex must be non-negative integers");
          return;
        }

        static_api_ptr_t<playlist_manager> playlists;
        const auto playlist = playlists->find_playlist(
            kPlaybackPlaylistName.data(), kPlaybackPlaylistName.size());
        const bool valid_queue =
            *queue_revision == playback_queue_revision_ &&
            playlist != std::numeric_limits<t_size>::max() &&
            *queue_index < playlists->playlist_get_item_count(playlist);
        if (valid_queue) {
          const auto queued = playlists->playlist_get_item_handle(
              playlist, static_cast<t_size>(*queue_index));
          if (queued.is_empty() ||
              _stricmp(queued->get_path(), path->c_str()) != 0 ||
              queued->get_subsong_index() != subsong) {
            bridge->fail(
                request.id, ErrorCode::InvalidParams,
                "queueIndex does not identify the requested track");
            return;
          }
          playlists->set_playing_playlist(playlist);
          if (!playlists->playlist_execute_default_action(
                  playlist, static_cast<t_size>(*queue_index))) {
            bridge->fail(
                request.id, ErrorCode::InternalError,
                "foobar2000 refused to start the queued track");
            return;
          }
          bridge->respond(
              request.id,
              "{\"accepted\":true,\"queueRevision\":" +
                  std::to_string(playback_queue_revision_) +
                  ",\"queueIndex\":" + std::to_string(*queue_index) + "}");
          return;
        }
        if (*queue_revision != playback_queue_revision_) {
          bridge->fail(
              request.id, ErrorCode::StateConflict, "queue revision mismatch",
              "{\"expectedRevision\":" +
                  std::to_string(playback_queue_revision_) + "}");
        } else {
          bridge->fail(
              request.id, ErrorCode::NotFound,
              "the requested queue item is no longer available");
        }
        return;
      }

      // Legacy/single-track fallback. This path is used only when the caller
      // supplied no usable Phoobarium queue reference.
      const auto request_id = request.id;
      const auto fallback_base_revision = playback_queue_revision_;
      resolve_paths_async(
          {*path},
          [this, request_id, path = *path,
           subsong, fallback_base_revision](metadb_handle_list_cref items) {
            auto resolved = std::make_shared<metadb_handle_list>(items);
            dispatch_to_foobar_main(
                [this, request_id, path, subsong, fallback_base_revision,
                 resolved]() {
                  auto* current_host = host();
                  if (current_host == nullptr) {
                    return;
                  }
                  try {
                    if (fallback_base_revision != playback_queue_revision_) {
                      current_host->fail(
                          request_id, ErrorCode::StateConflict,
                          "queue revision changed while the track was resolving",
                          "{\"expectedRevision\":" +
                              std::to_string(playback_queue_revision_) + "}");
                      return;
                    }
                    metadb_handle_list selected_items = select_resolved_items(
                        {path}, {subsong}, *resolved);
                    if (selected_items.get_count() == 0 && subsong == 0 &&
                        resolved->get_count() == 1) {
                      selected_items.add_item((*resolved)[0]);
                    }
                    if (selected_items.get_count() != 1) {
                      current_host->fail(
                          request_id, ErrorCode::NotFound,
                          "foobar2000 could not resolve the requested track/subsong");
                      return;
                    }
                    static_api_ptr_t<playlist_manager> playlists;
                    t_size playlist{};
                    if (!replace_playback_playlist(
                            *playlists.get_ptr(), selected_items, playlist) ||
                        !playlists->playlist_execute_default_action(playlist, 0)) {
                      current_host->fail(
                          request_id, ErrorCode::InternalError,
                          "foobar2000 refused to start the selected track");
                      return;
                    }
                    ++playback_queue_revision_;
                    current_host->respond(
                        request_id,
                        "{\"accepted\":true,\"queueRevision\":" +
                            std::to_string(playback_queue_revision_) +
                            ",\"queueIndex\":0}");
                  } catch (const std::exception& error) {
                    current_host->fail(
                        request_id, ErrorCode::InternalError, error.what());
                  } catch (...) {
                    current_host->fail(
                        request_id, ErrorCode::InternalError,
                        "single-track queue replacement failed");
                  }
                });
          },
          [this, request_id]() {
            dispatch_to_foobar_main([this, request_id]() {
              if (auto* current_host = host()) {
                current_host->fail(
                    request_id, ErrorCode::Busy,
                    "track resolution was cancelled");
              }
            });
          });
      return;
    }

    if (request.method == "player.replaceQueue" ||
        request.method == "player.appendQueue") {
      const auto paths = string_array_param(request.params_json, "paths");
      const auto subsongs = integer_array_param(
          request.params_json, "subsongs",
          std::numeric_limits<std::uint32_t>::max());
      if (!paths || !subsongs || paths->size() != subsongs->size()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "queue mutation requires equally-sized paths and subsongs arrays");
        return;
      }
      const bool append = request.method == "player.appendQueue";
      if (append && paths->empty()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.appendQueue requires at least one item");
        return;
      }
      const auto base_revision = integer_param(
          request.params_json, "baseRevision", playback_queue_revision_,
          std::numeric_limits<std::size_t>::max());
      if (base_revision != playback_queue_revision_) {
        bridge->fail(
            request.id, ErrorCode::StateConflict,
            "queue revision mismatch",
            "{\"expectedRevision\":" +
                std::to_string(playback_queue_revision_) + "}");
        return;
      }

      if (paths->empty()) {
        static_api_ptr_t<playlist_manager> playlists;
        metadb_handle_list empty;
        t_size playlist{};
        if (!replace_playback_playlist(*playlists.get_ptr(), empty, playlist)) {
          bridge->fail(
              request.id, ErrorCode::InternalError,
              "foobar2000 refused to clear the Phoobarium queue");
          return;
        }
        ++playback_queue_revision_;
        bridge->respond(
            request.id,
            "{\"accepted\":true,\"acceptedCount\":0,\"count\":0,\"revision\":" +
                std::to_string(playback_queue_revision_) + "}");
        return;
      }

      const auto request_id = request.id;
      resolve_paths_async(
          *paths,
          [this, request_id, append, base_revision, paths = *paths,
           subsongs = *subsongs](metadb_handle_list_cref items) {
            auto resolved = std::make_shared<metadb_handle_list>(items);
            dispatch_to_foobar_main(
                [this, request_id, append, base_revision, paths, subsongs,
                 resolved]() {
                  auto* current_host = host();
                  if (current_host == nullptr) {
                    return;
                  }
                  try {
                    if (base_revision != playback_queue_revision_) {
                      current_host->fail(
                          request_id, ErrorCode::StateConflict,
                          "queue revision changed while tracks were resolving",
                          "{\"expectedRevision\":" +
                              std::to_string(playback_queue_revision_) + "}");
                      return;
                    }
                    auto selected =
                        select_resolved_items(paths, subsongs, *resolved);
                    if (selected.get_count() != paths.size()) {
                      current_host->fail(
                          request_id, ErrorCode::NotFound,
                          "one or more queue tracks could not be resolved");
                      return;
                    }
                    static_api_ptr_t<playlist_manager> playlists;
                    t_size playlist{};
                    if (append) {
                      playlist = playlists->find_or_create_playlist_unlocked(
                          kPlaybackPlaylistName.data(),
                          kPlaybackPlaylistName.size());
                      if (!playlists->playlist_add_items(
                              playlist, selected, pfc::bit_array_false())) {
                        current_host->fail(
                            request_id, ErrorCode::InternalError,
                            "foobar2000 refused to append the queue items");
                        return;
                      }
                      playlists->set_playing_playlist(playlist);
                    } else if (!replace_playback_playlist(
                                   *playlists.get_ptr(), selected, playlist)) {
                      current_host->fail(
                          request_id, ErrorCode::InternalError,
                          "foobar2000 refused to replace the queue");
                      return;
                    }
                    ++playback_queue_revision_;
                    const auto count =
                        playlists->playlist_get_item_count(playlist);
                    current_host->respond(
                        request_id,
                        "{\"accepted\":true,\"acceptedCount\":" +
                            std::to_string(selected.get_count()) +
                            ",\"count\":" + std::to_string(count) +
                            ",\"revision\":" +
                            std::to_string(playback_queue_revision_) + "}");
                  } catch (const std::exception& error) {
                    current_host->fail(
                        request_id, ErrorCode::InternalError, error.what());
                  } catch (...) {
                    current_host->fail(
                        request_id, ErrorCode::InternalError,
                        "queue mutation failed after track resolution");
                  }
                });
          },
          [this, request_id]() {
            dispatch_to_foobar_main([this, request_id]() {
              if (auto* current_host = host()) {
                current_host->fail(
                    request_id, ErrorCode::Busy,
                    "queue resolution was cancelled");
              }
            });
          });
      return;
    }

    if (request.method == "player.beginQueueReplace") {
      const auto base_revision = optional_integer_param(
          request.params_json, "baseRevision",
          std::numeric_limits<std::size_t>::max());
      const auto total = optional_integer_param(
          request.params_json, "total", kMaximumQueueItems);
      if (!base_revision || !total) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.beginQueueReplace requires integer baseRevision and total");
        return;
      }
      if (*base_revision != playback_queue_revision_) {
        bridge->fail(
            request.id, ErrorCode::StateConflict, "queue revision mismatch",
            "{\"expectedRevision\":" +
                std::to_string(playback_queue_revision_) + "}");
        return;
      }
      if (queue_replace_stage_) {
        bridge->fail(
            request.id, ErrorCode::StateConflict,
            "another chunked queue replacement is already active");
        return;
      }
      auto stage = std::make_unique<QueueReplaceStage>();
      stage->transaction_id =
          "queue-" + std::to_string(++queue_transaction_counter_);
      stage->base_revision = *base_revision;
      stage->total = *total;
      const auto transaction_id = stage->transaction_id;
      queue_replace_stage_ = std::move(stage);
      bridge->respond(
          request.id,
          "{\"accepted\":true,\"transactionId\":\"" +
              escape_json_string(transaction_id) +
              "\",\"baseRevision\":" + std::to_string(*base_revision) +
              ",\"total\":" + std::to_string(*total) + "}");
      return;
    }

    if (request.method == "player.appendQueueChunk") {
      const auto transaction_id =
          string_param(request.params_json, "transactionId");
      const auto paths = string_array_param(request.params_json, "paths");
      const auto subsongs = integer_array_param(
          request.params_json, "subsongs",
          std::numeric_limits<std::uint32_t>::max());
      if (!transaction_id || !paths || !subsongs || paths->empty() ||
          paths->size() != subsongs->size()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.appendQueueChunk requires transactionId and matching non-empty arrays");
        return;
      }
      if (!queue_replace_stage_ ||
          queue_replace_stage_->transaction_id != *transaction_id) {
        bridge->fail(
            request.id, ErrorCode::NotFound,
            "chunked queue replacement transaction was not found");
        return;
      }
      if (queue_replace_stage_->resolution_pending) {
        bridge->fail(
            request.id, ErrorCode::Busy,
            "the previous queue chunk is still resolving");
        return;
      }
      if (queue_replace_stage_->items.get_count() + paths->size() >
          queue_replace_stage_->total) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "queue chunk would exceed the declared total");
        return;
      }

      // Phoobarium's scanner has already validated every path/subsong pair before
      // it can enter the managed queue. Re-opening hundreds of files here made
      // a full-library context hit the generic RPC timeout and exposed
      // foobar's Processing Files UI. Creating metadb handles directly keeps
      // staging deterministic and leaves validation to the scan generation.
      try {
        auto selected = create_scanned_queue_items(*paths, *subsongs);
        for (t_size index = 0; index < selected.get_count(); ++index) {
          queue_replace_stage_->items.add_item(selected[index]);
        }
        bridge->respond(
            request.id,
            "{\"accepted\":true,\"transactionId\":\"" +
                escape_json_string(*transaction_id) +
                "\",\"acceptedCount\":" +
                std::to_string(selected.get_count()) +
                ",\"stagedCount\":" +
                std::to_string(queue_replace_stage_->items.get_count()) +
                ",\"total\":" +
                std::to_string(queue_replace_stage_->total) + "}");
      } catch (const std::exception& error) {
        bridge->fail(request.id, ErrorCode::NotFound, error.what());
      } catch (...) {
        bridge->fail(
            request.id, ErrorCode::InternalError,
            "queue chunk staging failed while creating media handles");
      }
      return;
    }

    if (request.method == "player.commitQueueReplace") {
      const auto transaction_id =
          string_param(request.params_json, "transactionId");
      if (!transaction_id || !queue_replace_stage_ ||
          queue_replace_stage_->transaction_id != *transaction_id) {
        bridge->fail(
            request.id, ErrorCode::NotFound,
            "chunked queue replacement transaction was not found");
        return;
      }
      if (queue_replace_stage_->resolution_pending) {
        bridge->fail(
            request.id, ErrorCode::Busy, "a queue chunk is still resolving");
        return;
      }
      if (queue_replace_stage_->items.get_count() !=
          queue_replace_stage_->total) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "staged queue item count does not match the declared total",
            "{\"stagedCount\":" +
                std::to_string(queue_replace_stage_->items.get_count()) +
                ",\"total\":" + std::to_string(queue_replace_stage_->total) +
                "}");
        return;
      }
      if (queue_replace_stage_->base_revision != playback_queue_revision_) {
        bridge->fail(
            request.id, ErrorCode::StateConflict,
            "queue revision changed before the staged replacement committed",
            "{\"expectedRevision\":" +
                std::to_string(playback_queue_revision_) + "}");
        return;
      }

      metadb_handle_list replacement(queue_replace_stage_->items);
      static_api_ptr_t<playlist_manager> playlists;
      t_size playlist{};
      if (!replace_playback_playlist(
              *playlists.get_ptr(), replacement, playlist)) {
        bridge->fail(
            request.id, ErrorCode::InternalError,
            "foobar2000 refused to commit the staged queue");
        return;
      }
      const auto count = replacement.get_count();
      queue_replace_stage_.reset();
      ++playback_queue_revision_;
      bridge->respond(
          request.id,
          "{\"accepted\":true,\"count\":" + std::to_string(count) +
              ",\"revision\":" +
              std::to_string(playback_queue_revision_) + "}");
      return;
    }

    if (request.method == "player.cancelQueueReplace") {
      const auto transaction_id =
          string_param(request.params_json, "transactionId");
      if (!transaction_id || !queue_replace_stage_ ||
          queue_replace_stage_->transaction_id != *transaction_id) {
        bridge->fail(
            request.id, ErrorCode::NotFound,
            "chunked queue replacement transaction was not found");
        return;
      }
      queue_replace_stage_.reset();
      bridge->respond(
          request.id, "{\"accepted\":true,\"cancelled\":true}");
      return;
    }

    if (request.method == "player.playQueueIndex") {
      const auto queue_revision = optional_integer_param(
          request.params_json, "queueRevision",
          std::numeric_limits<std::size_t>::max());
      const auto queue_index = optional_integer_param(
          request.params_json, "queueIndex", kMaximumQueueItems);
      if (!queue_revision || !queue_index) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.playQueueIndex requires queueRevision and queueIndex");
        return;
      }
      if (*queue_revision != playback_queue_revision_) {
        bridge->fail(
            request.id, ErrorCode::StateConflict, "queue revision mismatch",
            "{\"expectedRevision\":" +
                std::to_string(playback_queue_revision_) + "}");
        return;
      }
      static_api_ptr_t<playlist_manager> playlists;
      const auto playlist = playlists->find_playlist(
          kPlaybackPlaylistName.data(), kPlaybackPlaylistName.size());
      if (playlist == std::numeric_limits<t_size>::max() ||
          *queue_index >= playlists->playlist_get_item_count(playlist)) {
        bridge->fail(
            request.id, ErrorCode::NotFound,
            "Phoobarium queue index was not found");
        return;
      }
      playlists->set_playing_playlist(playlist);
      if (!playlists->playlist_execute_default_action(
              playlist, static_cast<t_size>(*queue_index))) {
        bridge->fail(
            request.id, ErrorCode::InternalError,
            "foobar2000 refused to start the queued track");
        return;
      }
      bridge->respond(
          request.id,
          "{\"accepted\":true,\"queueRevision\":" +
              std::to_string(playback_queue_revision_) +
              ",\"queueIndex\":" + std::to_string(*queue_index) + "}");
      return;
    }

    if (request.method == "player.setPlaybackOrder") {
      const auto order_id = string_param(request.params_json, "orderId");
      const auto parsed = order_id ? parse_guid(*order_id) : std::nullopt;
      if (!parsed) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "player.setPlaybackOrder requires a stable orderId GUID");
        return;
      }
      static_api_ptr_t<playlist_manager> playlists;
      const auto count = playlists->playback_order_get_count();
      for (t_size index = 0; index < count; ++index) {
        if (playlists->playback_order_get_guid(index) != *parsed) {
          continue;
        }
        playlists->playback_order_set_active(index);
        const auto* name = playlists->playback_order_get_name(index);
        bridge->respond(
            request.id,
            "{\"accepted\":true,\"activePlaybackOrder\":" +
                playback_order_item_json(
                    *parsed, name == nullptr ? std::string_view{}
                                             : std::string_view{name}) +
                "}");
        return;
      }
      bridge->fail(
          request.id, ErrorCode::NotFound,
          "playback order GUID is not available in this foobar2000 instance");
      return;
    }

    if (request.method == "player.getState") {
      metadb_handle_ptr track;
      const auto has_track = control->get_now_playing(track);
      const auto playing = control->is_playing();
      const auto paused = control->is_paused();
      const auto duration_seconds = control->playback_get_length();
      const auto position_seconds = control->playback_get_position();
      const auto position_ms =
          std::isfinite(position_seconds) && position_seconds > 0
              ? static_cast<std::uint64_t>(position_seconds * 1000.0)
              : 0U;
      const auto duration_ms =
          std::isfinite(duration_seconds) && duration_seconds > 0
              ? static_cast<std::uint64_t>(duration_seconds * 1000.0)
              : 0U;
      const auto linear_volume = std::clamp(
          std::pow(10.0, static_cast<double>(control->get_volume()) / 20.0),
          0.0, 1.0);
      const std::string_view status =
          !playing ? "stopped" : (paused ? "paused" : "playing");

      static_api_ptr_t<playlist_manager> playlists;
      const auto order_count = playlists->playback_order_get_count();
      const auto active_order = playlists->playback_order_get_active();
      std::string available_orders{"["};
      std::string active_order_json{"null"};
      PlaybackOrderCompatibility compatibility;
      for (t_size index = 0; index < order_count; ++index) {
        if (index != 0) {
          available_orders.push_back(',');
        }
        const auto id = playlists->playback_order_get_guid(index);
        const auto* raw_name = playlists->playback_order_get_name(index);
        const std::string_view name =
            raw_name == nullptr ? std::string_view{} : std::string_view{raw_name};
        const auto item = playback_order_item_json(id, name);
        available_orders += item;
        if (index == active_order) {
          active_order_json = item;
          compatibility = playback_order_compatibility(name);
        }
      }
      available_orders.push_back(']');

      const auto queue_playlist = playlists->find_playlist(
          kPlaybackPlaylistName.data(), kPlaybackPlaylistName.size());
      const auto queue_total =
          queue_playlist == std::numeric_limits<t_size>::max()
              ? 0U
              : playlists->playlist_get_item_count(queue_playlist);
      t_size playing_playlist{};
      t_size playing_index{};
      const auto has_queue_index =
          playlists->get_playing_item_location(&playing_playlist, &playing_index) &&
          playing_playlist == queue_playlist;
      const auto current_index_json =
          has_queue_index ? std::to_string(playing_index) : std::string{"null"};

      std::string result =
          "{\"status\":\"" + std::string(status) + "\",\"track\":";
      result +=
          has_track ? player_track_json(track, duration_seconds) : "null";
      result +=
          ",\"positionMs\":" + std::to_string(position_ms) +
          ",\"durationMs\":" + std::to_string(duration_ms) +
          ",\"volume\":" + json_number(linear_volume) +
          ",\"muted\":" + (control->is_muted() ? "true" : "false") +
          ",\"shuffle\":" + (compatibility.shuffle ? "true" : "false") +
          ",\"repeatMode\":\"" + std::string(compatibility.repeat_mode) +
          "\",\"activePlaybackOrder\":" + active_order_json +
          ",\"availablePlaybackOrders\":" + available_orders +
          ",\"queueRevision\":" +
          std::to_string(playback_queue_revision_) + ",\"queueTotal\":" +
          std::to_string(queue_total) + ",\"currentIndex\":" +
          current_index_json + ",\"mock\":false}";
      bridge->respond(request.id, result);
    } else if (request.method == "player.play") {
      control->play_or_unpause();
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.pause") {
      control->pause(true);
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.resume") {
      control->pause(false);
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.togglePause") {
      control->play_or_pause();
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.stop") {
      control->stop();
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.next") {
      control->next();
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.previous") {
      control->previous();
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.seek") {
      const auto position_ms = number_param(request.params_json, "positionMs");
      if (!position_ms || *position_ms < 0 ||
          !control->playback_can_seek()) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "positionMs must be non-negative and the track seekable");
        return;
      }
      control->playback_seek(*position_ms / 1000.0);
      bridge->respond(request.id, "{}");
    } else if (request.method == "player.setVolume") {
      const auto volume = number_param(request.params_json, "volume");
      if (!volume || *volume < 0.0 || *volume > 1.0) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "volume must be between 0 and 1");
        return;
      }
      const auto decibels =
          *volume <= 0.0
              ? static_cast<float>(playback_control::volume_mute)
              : static_cast<float>(20.0 * std::log10(*volume));
      control->set_volume(decibels);
      bridge->respond(request.id, "{}");
    } else {
      bridge->fail(
          request.id, ErrorCode::UnknownMethod,
          "unknown player method");
    }
  } catch (const std::exception& error) {
    bridge->fail(
        request.id, ErrorCode::InternalError, error.what());
  } catch (...) {
    bridge->fail(
        request.id, ErrorCode::InternalError,
        "foobar playback service threw an unknown exception");
  }
#else
  bridge->fail(
      request.id, ErrorCode::UnknownMethod,
      "player adapter was disabled at component build time");
#endif
}

void FoobarAdapter::handle_library_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
  constexpr std::size_t kMaximumPageSize = 500;
  constexpr std::size_t kPageJsonBudget = 7U * 1024U * 1024U;
  const auto make_page =
      [this](std::string_view snapshot_id, std::size_t cursor,
             std::size_t limit) {
        std::scoped_lock lock(snapshot_mutex_);
        const auto total = snapshot_items_.size();
        const auto begin = std::min(cursor, total);
        auto end = begin;
        const auto requested_end = std::min(total, begin + limit);
        std::string result =
            "{\"snapshotId\":\"" + escape_json_string(snapshot_id) +
            "\",\"cursor\":" + std::to_string(begin) +
            ",\"total\":" + std::to_string(total) + ",\"tracks\":[";
        for (std::size_t index = begin; index < requested_end; ++index) {
          const auto extra =
              snapshot_items_[index].size() + (index == begin ? 0U : 1U);
          if (result.size() + extra > kPageJsonBudget) {
            break;
          }
          if (index != begin) {
            result.push_back(',');
          }
          result += snapshot_items_[index];
          end = index + 1;
        }
        result += "],\"nextCursor\":";
        result += end < total ? std::to_string(end) : "null";
        result += ",\"complete\":";
        result += end >= total ? "true}" : "false}";
        return result;
      };

  if (request.method == "library.getRoots") {
    try {
      metadb_handle_list items;
      static_api_ptr_t<library_manager> library;
      library->get_all_items(items);
      std::vector<std::string> roots;
      for (t_size index = 0; index < items.get_count(); ++index) {
        pfc::string8 relative;
        if (!library->get_relative_path(items[index], relative)) {
          continue;
        }
        const std::string full = items[index]->get_path();
        const std::string suffix = relative.c_str();
        if (suffix.empty() || full.size() < suffix.size()) {
          continue;
        }
        const auto offset = full.size() - suffix.size();
        if (_strnicmp(
                full.c_str() + offset, suffix.c_str(), suffix.size()) != 0) {
          continue;
        }
        auto root = full.substr(0, offset);
        while (!root.empty() &&
               (root.back() == '\\' || root.back() == '/')) {
          root.pop_back();
        }
        if (root.empty()) {
          continue;
        }
        const auto duplicate = std::any_of(
            roots.begin(), roots.end(), [&root](const std::string& existing) {
              return _stricmp(existing.c_str(), root.c_str()) == 0;
            });
        if (!duplicate) {
          roots.push_back(std::move(root));
        }
      }
      std::string result{"{\"roots\":["};
      for (std::size_t index = 0; index < roots.size(); ++index) {
        if (index != 0) {
          result.push_back(',');
        }
        result += "\"" + escape_json_string(roots[index]) + "\"";
      }
      result += "]}";
      bridge->respond(request.id, result);
    } catch (const std::exception& error) {
      bridge->fail(request.id, ErrorCode::InternalError, error.what());
    }
    return;
  }

  if (request.method == "library.beginSnapshot") {
    try {
      metadb_handle_list items;
      append_adapter_diagnostic("library snapshot: reading item handles");
      static_api_ptr_t<library_manager>()->get_all_items(items);
      append_adapter_diagnostic(
          "library snapshot: item count " +
          std::to_string(static_cast<std::size_t>(items.get_count())));
      std::vector<std::string> snapshot;
      snapshot.reserve(static_cast<std::size_t>(items.get_count()));
      for (t_size index = 0; index < items.get_count(); ++index) {
        snapshot.push_back(track_json(items[index]));
        if ((index + 1) % 500 == 0) {
          append_adapter_diagnostic(
              "library snapshot: serialized " +
              std::to_string(static_cast<std::size_t>(index + 1)));
        }
      }

      std::string snapshot_id;
      {
        std::scoped_lock lock(snapshot_mutex_);
        snapshot_id = "library-" + std::to_string(++snapshot_counter_);
        snapshot_id_ = snapshot_id;
        snapshot_items_ = std::move(snapshot);
      }
      append_adapter_diagnostic("library snapshot: responding with first page");
      bridge->respond(request.id, make_page(snapshot_id, 0, 250));
    } catch (const std::exception& error) {
      bridge->fail(request.id, ErrorCode::InternalError, error.what());
    } catch (...) {
      bridge->fail(
          request.id, ErrorCode::InternalError,
          "foobar library service threw an unknown exception");
    }
    return;
  }

  if (request.method != "library.getPage") {
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "supported library methods are getRoots, beginSnapshot and getPage");
    return;
  }

  try {
    const auto snapshot_id =
        string_param(request.params_json, "snapshotId");
    if (!snapshot_id) {
      bridge->fail(
          request.id, ErrorCode::InvalidParams,
          "snapshotId is required");
      return;
    }
    const auto cursor =
        integer_param(request.params_json, "cursor", 0, 10'000'000);
    const auto limit =
        integer_param(request.params_json, "limit", 250, kMaximumPageSize);

    {
      std::scoped_lock lock(snapshot_mutex_);
      if (snapshot_id_ != *snapshot_id) {
        bridge->fail(
            request.id, ErrorCode::NotFound,
            "library snapshot was not found or was invalidated");
        return;
      }
    }
    bridge->respond(request.id, make_page(*snapshot_id, cursor, limit));
  } catch (const std::exception& error) {
    bridge->fail(
        request.id, ErrorCode::InternalError, error.what());
  } catch (...) {
    bridge->fail(
        request.id, ErrorCode::InternalError,
        "foobar library service threw an unknown exception");
  }
#else
  bridge->fail(
      request.id, ErrorCode::UnknownMethod,
      "library adapter was disabled at component build time");
#endif
}

void FoobarAdapter::handle_media_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_LIBRARY_ADAPTER
  if (request.method != "media.inspectPaths") {
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "supported media method is inspectPaths");
    return;
  }
  const auto paths = string_array_param(request.params_json, "paths");
  if (!paths || paths->empty() || paths->size() > 500) {
    bridge->fail(
        request.id, ErrorCode::InvalidParams,
        "media.inspectPaths requires between 1 and 500 paths");
    return;
  }
  const auto request_id = request.id;
  const auto inspection_paths = *paths;
  struct InspectionResult {
    std::string json;
    std::string error;
    bool cancelled{false};
  };
  auto result = std::make_shared<InspectionResult>();

  // playlist_incoming_item_filter::process_locations_async() is intended for
  // interactive playlist imports. Even with op_flag_delay_ui it is explicitly
  // allowed to show a "Processing files" progress dialog for slow batches.
  // Managed-library scans must stay headless, so inspect supported inputs
  // directly on a worker and serialize their subsongs without invoking that UI
  // pipeline.
  fb2k::splitTask([this, request_id, inspection_paths, result]() {
    auto& abort = fb2k::mainAborter();
    try {
      std::string tracks_json{"{\"tracks\":["};
      bool have_track = false;
      for (const auto& source_path : inspection_paths) {
        abort.check();
        try {
          pfc::string8 canonical_path;
          filesystem::g_get_canonical_path(
              source_path.c_str(), canonical_path);

          input_info_reader::ptr reader;
          input_entry::g_open_for_info_read(
              reader, file::ptr{}, canonical_path.c_str(), abort);
          const auto subsong_count = reader->get_subsong_count();
          for (t_uint32 index = 0; index < subsong_count; ++index) {
            abort.check();
            const auto subsong = reader->get_subsong(index);
            file_info_impl info;
            try {
              reader->get_info(subsong, info, abort);
            } catch (const exception_aborted&) {
              throw;
            } catch (const std::exception&) {
              append_adapter_diagnostic(
                  "headless media inspection skipped an unreadable subsong");
              continue;
            } catch (...) {
              append_adapter_diagnostic(
                  "headless media inspection skipped an unreadable subsong");
              continue;
            }

            if (have_track) {
              tracks_json.push_back(',');
            }
            tracks_json += complete_track_json(
                canonical_path.c_str(), subsong, info, info.get_length());
            have_track = true;
          }
        } catch (const exception_aborted&) {
          throw;
        } catch (const exception_io_unsupported_format&) {
          // Enumeration deliberately includes candidate extensions. Unsupported
          // files are omitted just as process_locations_async omitted them.
        } catch (const std::exception&) {
          append_adapter_diagnostic(
              "headless media inspection skipped an unreadable path");
        } catch (...) {
          append_adapter_diagnostic(
              "headless media inspection skipped an unreadable path");
        }
      }
      tracks_json += "]}";
      result->json = std::move(tracks_json);
    } catch (const exception_aborted&) {
      result->cancelled = true;
    } catch (const std::exception& error) {
      result->error = error.what();
    } catch (...) {
      result->error = "foobar could not inspect the media paths";
    }

    fb2k::inMainThread([this, request_id, result]() {
      if (auto* current_host = host()) {
        if (result->cancelled) {
          current_host->fail(
              request_id, ErrorCode::Busy,
              "media inspection was cancelled");
        } else if (!result->error.empty()) {
          current_host->fail(
              request_id, ErrorCode::InternalError, result->error);
        } else {
          current_host->respond(request_id, result->json);
        }
      }
    });
  });
#else
  bridge->fail(
      request.id, ErrorCode::UnknownMethod,
      "media adapter was disabled at component build time");
#endif
}

void FoobarAdapter::handle_artwork_request(const RequestEnvelope& request) {
#if PHOOBARIUM_SDK_ENABLE_ARTWORK_ADAPTER
  if (request.method != "artwork.get") {
    if (auto* bridge = host()) {
      bridge->fail(
          request.id, ErrorCode::UnknownMethod,
          "unsupported artwork method");
    }
    return;
  }
  const auto path = string_param(request.params_json, "path");
  const auto paths = string_array_param(request.params_json, "paths");
  const auto subsongs = integer_array_param(
      request.params_json, "subsongs",
      std::numeric_limits<std::uint32_t>::max());
  const auto staging_path = string_param(request.params_json, "stagingPath");
  const auto subsong = integer_param(
      request.params_json, "subsong", 0,
      std::numeric_limits<std::uint32_t>::max());
  const bool has_group = paths && subsongs && !paths->empty() &&
                         paths->size() == subsongs->size() && paths->size() <= 16;
  if (!has_group && (!path || path->empty())) {
    if (auto* bridge = host()) {
      bridge->fail(
          request.id, ErrorCode::InvalidEnvelope,
          "artwork.get requires a media path or a matching paths/subsongs group");
    }
    return;
  }

  const auto request_id = request.id;
  metadb_handle_list selected_items;
  try {
    if (has_group) {
      for (std::size_t index = 0; index < paths->size(); ++index) {
        pfc::string8 canonical_path;
        filesystem::g_get_canonical_path((*paths)[index].c_str(), canonical_path);
        selected_items.add_item(static_api_ptr_t<metadb>()->handle_create(
            canonical_path, static_cast<t_uint32>((*subsongs)[index])));
      }
    } else {
      pfc::string8 canonical_path;
      filesystem::g_get_canonical_path(path->c_str(), canonical_path);
      selected_items.add_item(static_api_ptr_t<metadb>()->handle_create(
          canonical_path, static_cast<t_uint32>(subsong)));
    }
  } catch (const std::exception& error) {
    if (auto* bridge = host()) {
      bridge->fail(request_id, ErrorCode::NotFound, error.what());
    }
    return;
  }

  struct ArtworkResult {
    std::vector<std::byte> bytes;
    bool staged{false};
    std::size_t byte_count{0};
    std::string error;
  };
  auto result = std::make_shared<ArtworkResult>();
  enqueue_artwork_job(
      [this, request_id, result, selected_items, staging_path]() {
        auto& abort = fb2k::mainAborter();
        try {
          abort.check();
          pfc::list_t<GUID> ids;
          ids.add_item(album_art_ids::cover_front);
          ids.add_item(album_art_ids::icon);
          ids.add_item(album_art_ids::disc);
          ids.add_item(album_art_ids::artist);
          ids.add_item(album_art_ids::cover_back);
          static_api_ptr_t<album_art_manager_v2> artwork;
          auto extractor = artwork->open(selected_items, ids, abort);
          album_art_data_ptr data;
          for (t_size index = 0; index < ids.get_count(); ++index) {
            try {
              data = extractor->query(ids[index], abort);
              if (data.is_valid()) {
                break;
              }
            } catch (const exception_album_art_not_found&) {
            }
          }
          if (data.is_empty()) {
            result->error = "front cover artwork was not found";
          } else {
            constexpr std::size_t kMaxInlineArtworkBytes =
                5U * 1024U * 1024U;
            constexpr std::size_t kMaxStagedArtworkBytes =
                64U * 1024U * 1024U;
            const auto byte_count = data->get_size();
            if (byte_count > kMaxStagedArtworkBytes) {
              result->error = "artwork is larger than the managed staging limit";
            } else {
              const auto* begin =
                  static_cast<const std::byte*>(data->get_ptr());
              result->byte_count = byte_count;
              if (staging_path && !staging_path->empty()) {
                std::ofstream output(
                    std::filesystem::u8path(*staging_path),
                    std::ios::binary | std::ios::trunc);
                if (!output) {
                  result->error = "could not create the artwork staging file";
                } else {
                  output.write(
                      reinterpret_cast<const char*>(data->get_ptr()),
                      static_cast<std::streamsize>(byte_count));
                  output.flush();
                  if (output) {
                    result->staged = true;
                  } else {
                    result->error = "could not write the artwork staging file";
                  }
                }
              } else if (byte_count <= kMaxInlineArtworkBytes) {
                result->bytes.assign(begin, begin + byte_count);
              } else {
                result->error =
                    "artwork needs managed staging because it exceeds the inline transfer limit";
              }
            }
          }
        } catch (const exception_aborted&) {
          result->error = "artwork extraction was cancelled";
        } catch (const std::exception& error) {
          result->error = error.what();
        } catch (...) {
          result->error = "foobar could not extract album artwork";
        }

        fb2k::inMainThread([this, request_id, result]() {
          if (auto* bridge = host()) {
            if (!result->error.empty() ||
                (!result->staged && result->bytes.empty())) {
              bridge->fail(
                  request_id, ErrorCode::NotFound,
                  result->error.empty() ? "album artwork was not found"
                                        : result->error);
            } else if (result->staged) {
              bridge->respond(
                  request_id,
                  "{\"encoding\":\"staged\",\"data\":\"\",\"byteLength\":" +
                      std::to_string(result->byte_count) + "}");
            } else {
              const auto encoded = base64_encode(result->bytes);
              bridge->respond(
                  request_id,
                  "{\"encoding\":\"base64\",\"data\":\"" + encoded +
                      "\"}");
            }
          }
        });
      });
#else
  if (auto* bridge = host()) {
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "artwork adapter was not enabled in this Bridge build");
  }
#endif
}

void FoobarAdapter::enqueue_artwork_job(std::function<void()> job) {
  bool start_worker = false;
  {
    std::scoped_lock lock(artwork_jobs_mutex_);
    artwork_jobs_.push_back(std::move(job));
    if (!artwork_worker_running_) {
      artwork_worker_running_ = true;
      start_worker = true;
    }
  }
  if (start_worker) {
    fb2k::splitTask([this]() { drain_artwork_jobs(); });
  }
}

void FoobarAdapter::drain_artwork_jobs() {
  for (;;) {
    std::function<void()> job;
    {
      std::scoped_lock lock(artwork_jobs_mutex_);
      if (artwork_jobs_.empty() || fb2k::mainAborter().is_aborting()) {
        artwork_jobs_.clear();
        artwork_worker_running_ = false;
        return;
      }
      job = std::move(artwork_jobs_.front());
      artwork_jobs_.pop_front();
    }
    job();
  }
}

void FoobarAdapter::handle_host_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
  try {
    static_api_ptr_t<ui_control> ui;
    if (request.method == "host.openPreferences") {
      GUID page_id = preferences_page::guid_output;
      if (const auto page_guid =
              string_param(request.params_json, "pageGuid")) {
        const auto parsed = parse_guid(*page_guid);
        if (!parsed) {
          bridge->fail(
              request.id, ErrorCode::InvalidParams,
              "host.openPreferences pageGuid must be a GUID");
          return;
        }
        if (!is_visible_native_preference_page(*parsed)) {
          bridge->fail(
              request.id, ErrorCode::NotFound,
              "requested Preferences page is unavailable or hidden");
          return;
        }
        page_id = *parsed;
      } else {
        const auto page =
            string_param(request.params_json, "page").value_or("output");
        if (page == "output") {
          page_id = preferences_page::guid_output;
        } else if (page == "dsp") {
          page_id = preferences_page::guid_dsp;
        } else if (page == "playback") {
          page_id = preferences_page::guid_playback;
        } else if (page == "components") {
          page_id = preferences_page::guid_components;
        } else if (page == "decoding") {
          page_id = preferences_page::guid_input;
        } else if (page == "advanced") {
          page_id = preferences_page::guid_advanced;
        } else {
          bridge->fail(
              request.id, ErrorCode::InvalidParams,
              "unknown Preferences page alias; use a catalog pageGuid");
          return;
        }
      }
      ui->show_preferences(page_id);
      bridge->respond(request.id, "{\"opened\":true}");
      return;
    }
    if (request.method == "host.showNativeUi") {
      ui->activate();
      bridge->respond(request.id, "{\"visible\":true}");
      return;
    }
    if (request.method == "host.hideNativeUi") {
      ui->hide();
      bridge->respond(request.id, "{\"visible\":false}");
      return;
    }
    if (request.method == "host.exit") {
      bridge->respond(request.id, "{\"accepted\":true}");
      static_cast<void>(standard_commands::main_exit());
      return;
    }
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "supported host methods are openPreferences, showNativeUi, "
        "hideNativeUi and exit");
  } catch (const std::exception& error) {
    bridge->fail(request.id, ErrorCode::InternalError, error.what());
  }
}

void FoobarAdapter::handle_playlist_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_PLAYLIST_ADAPTER
  try {
    static_api_ptr_t<playlist_manager> playlists;
    if (request.method == "playlist.list") {
      const auto count = playlists->get_playlist_count();
      const auto active = playlists->get_active_playlist();
      const auto playing = playlists->get_playing_playlist();
      std::string result{"{\"playlists\":["};
      for (t_size index = 0; index < count; ++index) {
        if (index != 0) {
          result.push_back(',');
        }
        pfc::string8 name;
        const auto has_name = playlists->playlist_get_name(index, name);
        result +=
            "{\"id\":\"" + std::to_string(index) + "\",\"name\":\"" +
            escape_json_string(has_name ? name.c_str() : "") +
            "\",\"description\":null,\"trackCount\":" +
            std::to_string(playlists->playlist_get_item_count(index)) +
            ",\"durationMs\":0,\"artworkUrls\":[],\"updatedAt\":\"\"" +
            ",\"active\":" + (index == active ? "true" : "false") +
            ",\"playing\":" + (index == playing ? "true}" : "false}");
      }
      result += "]}";
      bridge->respond(request.id, result);
      return;
    }

    if (request.method == "playlist.getItems") {
      const auto playlist_id =
          string_param(request.params_json, "playlistId");
      if (!playlist_id) {
        bridge->fail(
            request.id, ErrorCode::InvalidParams,
            "playlistId is required");
        return;
      }
      t_size playlist_index{};
      const auto parsed = std::from_chars(
          playlist_id->data(), playlist_id->data() + playlist_id->size(),
          playlist_index);
      if (parsed.ec != std::errc{} ||
          parsed.ptr != playlist_id->data() + playlist_id->size() ||
          playlist_index >= playlists->get_playlist_count()) {
        bridge->fail(
            request.id, ErrorCode::NotFound, "playlist was not found");
        return;
      }

      constexpr std::size_t kMaximumPageSize = 500;
      const auto cursor =
          integer_param(request.params_json, "cursor", 0, 10'000'000);
      const auto limit =
          integer_param(request.params_json, "limit", 250, kMaximumPageSize);
      const auto total = static_cast<std::size_t>(
          playlists->playlist_get_item_count(playlist_index));
      const auto begin = std::min(cursor, total);
      const auto end = std::min(total, begin + limit);
      std::string result =
          "{\"playlistId\":\"" + escape_json_string(*playlist_id) +
          "\",\"cursor\":" + std::to_string(begin) +
          ",\"total\":" + std::to_string(total) + ",\"items\":[";
      for (std::size_t index = begin; index < end; ++index) {
        if (index != begin) {
          result.push_back(',');
        }
        result += track_json(playlists->playlist_get_item_handle(
            playlist_index, static_cast<t_size>(index)));
      }
      result += "],\"nextCursor\":";
      result += end < total ? std::to_string(end) : "null";
      result += ",\"complete\":";
      result += end >= total ? "true}" : "false}";
      bridge->respond(request.id, result);
      return;
    }

    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "supported playlist methods are list and getItems");
  } catch (const std::exception& error) {
    bridge->fail(request.id, ErrorCode::InternalError, error.what());
  } catch (...) {
    bridge->fail(
        request.id, ErrorCode::InternalError,
        "foobar playlist service threw an unknown exception");
  }
#else
  bridge->fail(
      request.id, ErrorCode::UnknownMethod,
      "playlist adapter was disabled at component build time");
#endif
}

void FoobarAdapter::handle_queue_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_PLAYLIST_ADAPTER
  if (request.method != "queue.get") {
    bridge->fail(
        request.id, ErrorCode::UnknownMethod,
        "only queue.get is implemented");
    return;
  }
  try {
    pfc::list_t<t_playback_queue_item> contents;
    static_api_ptr_t<playlist_manager>()->queue_get_contents(contents);
    std::string result{"{\"items\":["};
    for (t_size index = 0; index < contents.get_count(); ++index) {
      if (index != 0) {
        result.push_back(',');
      }
      const auto& item = contents[index];
      result += "{\"index\":" + std::to_string(index) +
                ",\"playlistId\":";
      // The SDK uses the all-bits-one t_size sentinel for queue entries that
      // are not associated with a playlist.
      if (item.m_playlist == std::numeric_limits<t_size>::max()) {
        result += "null,\"playlistItemIndex\":null";
      } else {
        result += "\"" + std::to_string(item.m_playlist) +
                  "\",\"playlistItemIndex\":" +
                  std::to_string(item.m_item);
      }
      result += ",\"track\":" + track_json(item.m_handle) + "}";
    }
    result += "]}";
    bridge->respond(request.id, result);
  } catch (const std::exception& error) {
    bridge->fail(request.id, ErrorCode::InternalError, error.what());
  } catch (...) {
    bridge->fail(
        request.id, ErrorCode::InternalError,
        "foobar playback queue service threw an unknown exception");
  }
#else
  bridge->fail(
      request.id, ErrorCode::UnknownMethod,
      "queue adapter was disabled at component build time");
#endif
}

std::string FoobarAdapter::audio_settings_json() const {
  constexpr std::string_view default_output_json =
      "{\"devices\":[],\"current\":{\"outputId\":null,"
      "\"deviceId\":null,\"bufferMs\":0,\"bitDepth\":0,"
      "\"dither\":false,\"fades\":false,\"mode\":null},"
      "\"supports\":{\"buffer\":{\"minMs\":50,\"maxMs\":30000,\"stepMs\":10},"
      "\"bitDepth\":false,\"dither\":false,"
      "\"fades\":true},"
      "\"deviceOverrides\":{\"supported\":false,\"reason\":"
      "\"foobar SDK 2.25.10 does not expose the core per-device override table\"},"
      "\"fadingTimings\":{\"supported\":false,\"reason\":"
      "\"outputCoreConfig_t exposes only the global fading flag, not event timings or curves\"}}";
  constexpr std::string_view default_dsp_json =
      "{\"chain\":[],\"available\":[],\"presets\":[]}";
  constexpr std::string_view default_replay_gain_json =
      "{\"sourceMode\":\"none\",\"processingMode\":\"none\","
      "\"preampWithoutRgDb\":0,\"preampWithRgDb\":0,"
      "\"constraints\":{\"preampWithoutRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1},"
      "\"preampWithRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1}}}";
  constexpr std::string_view default_playback_order_json =
      "{\"orders\":[],\"activeOrderId\":null,\"entries\":[]}";
  std::string output_json{default_output_json};
  std::string dsp_json{default_dsp_json};
  std::string replay_gain_json{default_replay_gain_json};
  std::string playback_order_json{default_playback_order_json};
  bool output_available = false;
  bool dsp_available = false;
  bool replay_gain_available = false;
  bool playback_available = false;
  bool advanced_available = false;
  bool components_available = false;
  bool decoders_available = false;
  bool native_preferences_available = false;
  bool network_core_available = false;

#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
  try {
    static_api_ptr_t<output_manager_v2> manager;
    outputCoreConfig_t config{};
    manager->getCoreConfig(config);
    std::string selected_output_mode;
    std::uint32_t selected_output_flags = 0;
    try {
      const auto selected_output = output_entry::g_find(config.m_output);
      const auto* selected_name = selected_output->get_name();
      selected_output_mode = selected_name == nullptr ? "" : selected_name;
      selected_output_flags = selected_output->get_config_flags_compat();
    } catch (...) {
      append_adapter_diagnostic("selected output module metadata query failed");
    }
    std::string devices{"["};
    bool first = true;
    manager->listDevices([&](const char* name, const GUID& output,
                             const GUID& device) {
      if (!first) {
        devices.push_back(',');
      }
      first = false;
      std::string output_mode;
      try {
        const auto entry = output_entry::g_find(output);
        const auto* entry_name = entry->get_name();
        output_mode = entry_name == nullptr ? "" : entry_name;
      } catch (...) {
        output_mode.clear();
      }
      devices += "{\"outputId\":" + guid_json(output) +
                 ",\"deviceId\":" + guid_json(device) +
                 ",\"displayName\":\"" +
                 escape_json_string(name == nullptr ? "" : name) +
                 "\",\"name\":\"" +
                 escape_json_string(name == nullptr ? "" : name) +
                 "\",\"mode\":" +
                 (output_mode.empty() ? std::string{"null"}
                                      : json_string_value(output_mode)) +
                 ",\"isDefault\":" +
                 (output == config.m_output && device == config.m_device
                      ? "true}"
                      : "false}");
    });
    devices += "]";
    const auto output_id = guid_json(config.m_output);
    const auto device_id = guid_json(config.m_device);
    output_json = "{\"devices\":" + devices + ",\"current\":{\"outputId\":" +
                  output_id + ",\"deviceId\":" + device_id +
                  ",\"bufferMs\":" + json_number(config.m_buffer_length * 1000.0) +
                  ",\"bitDepth\":" + std::to_string(config.m_bitDepth) +
                  ",\"dither\":" +
                  ((config.m_flags & outputCoreConfig_t::flagUseDither) != 0
                       ? "true"
                       : "false") +
                  ",\"fades\":" +
                  ((config.m_flags & outputCoreConfig_t::flagUseFades) != 0
                       ? "true"
                       : "false") +
                  ",\"mode\":" +
                  (selected_output_mode.empty()
                       ? std::string{"null"}
                       : json_string_value(selected_output_mode)) +
                  "},\"supports\":{\"buffer\":{\"minMs\":50,\"maxMs\":30000,\"stepMs\":10},"
                  "\"bitDepth\":" +
                  ((selected_output_flags & output_entry::flag_needs_bitdepth_config) != 0
                       ? "[16,24,32]"
                       : "false") +
                  ",\"dither\":" +
                  ((selected_output_flags & output_entry::flag_needs_dither_config) != 0
                       ? "true"
                       : "false") +
                  ",\"fades\":true},"
                  "\"deviceOverrides\":{\"supported\":false,\"reason\":"
                  "\"foobar SDK 2.25.10 does not expose the core per-device override table\"},"
                  "\"fadingTimings\":" + fading_timings_json() + "}";
    output_available = true;
  } catch (...) {
    append_adapter_diagnostic("audio output settings query failed");
  }

#ifdef FOOBAR2000_HAVE_DSP
  try {
    static_api_ptr_t<dsp_config_manager> manager;
    dsp_chain_config_impl config;
    manager->get_core_settings(config);
    dsp_chain_config_impl chain(config);
    std::string chain_json{"["};
    for (t_size index = 0; index < chain.get_count(); ++index) {
      if (index != 0) {
        chain_json.push_back(',');
      }
      const auto& preset = chain.get_item(index);
      pfc::string8 name;
      if (!dsp_entry::g_name_from_guid(name, preset.get_owner())) {
        const auto* fallback_name = chain.get_dsp_name(index);
        if (fallback_name != nullptr) {
          name = fallback_name;
        }
      }
      const auto owner_id = guid_json(preset.get_owner());
      const auto owner_text = guid_text(preset.get_owner());
      const auto configurable = dsp_entry::g_have_config_popup(preset);
      chain_json += "{\"instanceId\":\"" +
                    escape_json_string(owner_text + "#" + std::to_string(index)) +
                    "\",\"ownerId\":" + owner_id + ",\"name\":\"" +
                    escape_json_string(name.c_str()) +
                    "\",\"configurable\":" +
                    (configurable ? "true" : "false") +
                    ",\"enabled\":true" +
                    equalizer_parameters_json(preset) + "}";
    }
    chain_json += "]";

    std::string available{"["};
    std::size_t available_index = 0;
    for (auto entry : dsp_entry::enumerate()) {
      if (available_index++ != 0) {
        available.push_back(',');
      }
      pfc::string8 name;
      entry->get_name(name);
      available += "{\"ownerId\":" + guid_json(entry->get_guid()) +
                   ",\"name\":\"" + escape_json_string(name.c_str()) +
                   "\",\"configurable\":" +
                   (entry->have_config_popup() ? "true}" : "false}");
    }
    available += "]";

    static_api_ptr_t<dsp_config_manager_v2> manager_v2;
    const auto count = manager_v2->get_preset_count();
    std::string presets{"["};
    for (std::size_t index = 0; index < count; ++index) {
      if (index != 0) {
        presets.push_back(',');
      }
      pfc::string8 name;
      manager_v2->get_preset_name(index, name);
      dsp_chain_config_impl preset;
      manager_v2->get_preset_data(index, preset);
      presets += "{\"index\":" + std::to_string(index) +
                 ",\"name\":\"" + escape_json_string(name.c_str()) +
                 "\",\"selected\":" +
                 (index == manager_v2->get_selected_preset() ? "true}" : "false}");
    }
    presets += "]";
    dsp_json = "{\"chain\":" + chain_json + ",\"available\":" + available +
               ",\"presets\":" +
               presets + "}";
    dsp_available = true;
  } catch (...) {
    append_adapter_diagnostic("audio DSP settings query failed");
  }
#endif

  try {
    static_api_ptr_t<replaygain_manager_v2> manager;
    t_replaygain_config config;
    manager->get_core_settings(config);
    const auto source_mode = config.m_source_mode == t_replaygain_config::source_mode_track
                                 ? "track"
                                 : config.m_source_mode == t_replaygain_config::source_mode_album
                                       ? "album"
                                       : config.m_source_mode == t_replaygain_config::source_mode_byPlaybackOrder
                                             ? "byPlaybackOrder"
                                             : "none";
    const auto processing_mode =
        config.m_processing_mode == t_replaygain_config::processing_mode_gain
            ? "gain"
            : config.m_processing_mode == t_replaygain_config::processing_mode_gain_and_peak
                  ? "gainAndPeak"
                  : config.m_processing_mode == t_replaygain_config::processing_mode_peak
                        ? "peak"
                        : "none";
    replay_gain_json =
        "{\"sourceMode\":\"" + std::string(source_mode) +
        "\",\"processingMode\":\"" + std::string(processing_mode) +
        "\",\"preampWithoutRgDb\":" + json_number(config.m_preamp_without_rg) +
        ",\"preampWithRgDb\":" + json_number(config.m_preamp_with_rg) +
        ",\"constraints\":{\"preampWithoutRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1},"
        "\"preampWithRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1}}}";
    replay_gain_available = true;
  } catch (...) {
    append_adapter_diagnostic("audio ReplayGain settings query failed");
  }

  try {
    static_api_ptr_t<playlist_manager> manager;
    const auto count = manager->playback_order_get_count();
    const auto active = manager->playback_order_get_active();
    std::string modes{"["};
    for (t_size index = 0; index < count; ++index) {
      if (index != 0) {
        modes.push_back(',');
      }
      const auto* name = manager->playback_order_get_name(index);
      modes += "{\"id\":" + guid_json(manager->playback_order_get_guid(index)) +
               ",\"name\":\"" +
               escape_json_string(name == nullptr ? "" : name) +
               "\"}";
    }
    modes += "]";
    const std::string active_guid =
        active < count ? guid_json(manager->playback_order_get_guid(active))
                       : std::string{"null"};
    playback_order_json = "{\"orders\":" + modes +
                          ",\"activeOrderId\":" + active_guid + "}";
    playback_available = true;
  } catch (...) {
    append_adapter_diagnostic("audio playback order query failed");
  }
#endif

  output_json = validated_audio_fragment(
      "output", std::move(output_json), default_output_json);
  dsp_json = validated_audio_fragment(
      "DSP", std::move(dsp_json), default_dsp_json);
  replay_gain_json = validated_audio_fragment(
      "ReplayGain", std::move(replay_gain_json), default_replay_gain_json);
  playback_order_json = validated_audio_fragment(
      "playback order", std::move(playback_order_json),
      default_playback_order_json);

  std::vector<AdvancedEntryJson> advanced_entries;
  std::string components{"[]"};
  std::string decoders{"[]"};
  std::string native_preferences{"[]"};
  try {
    advanced_entries = enumerate_advanced_settings();
    advanced_available = true;
  } catch (...) {
    append_adapter_diagnostic("Advanced settings enumeration failed");
  }
  try {
    components = components_json();
    components_available = true;
  } catch (...) {
    append_adapter_diagnostic("component enumeration failed");
  }
  try {
    decoders = decoders_json();
    decoders_available = true;
  } catch (...) {
    append_adapter_diagnostic("decoder inventory enumeration failed");
  }
  try {
    native_preferences = native_preferences_json();
    native_preferences_available = true;
  } catch (...) {
    append_adapter_diagnostic("Preferences catalog enumeration failed");
  }
  const auto buffering_json = advanced_entries_json(advanced_entries, "buffering");
  auto decoding_json = advanced_entries_json(advanced_entries, "decoding");
  auto network_json = advanced_entries_json(advanced_entries, "network");
  const auto advanced_json = advanced_entries_json(advanced_entries);
  const auto playback_entries_json = advanced_entries_json(advanced_entries, "playback");
  const auto output_entries_json = advanced_entries_json(advanced_entries, "output");
  if (const auto entries = raw_value_param(playback_entries_json, "entries")) {
    if (playback_order_json.find("\"entries\"") == std::string::npos &&
        !playback_order_json.empty() && playback_order_json.back() == '}') {
      playback_order_json.pop_back();
      playback_order_json += ",\"entries\":" + std::string(*entries) + "}";
    }
  }
  if (const auto entries = raw_value_param(output_entries_json, "entries")) {
    if (!output_json.empty() && output_json.back() == '}') {
      output_json.pop_back();
      output_json +=
          ",\"advancedEntries\":" + std::string(*entries) + "}";
    }
  }
  if (!decoding_json.empty() && decoding_json.back() == '}') {
    decoding_json.pop_back();
    decoding_json += ",\"decoders\":" + decoders + "}";
  }
  if (!network_json.empty() && network_json.back() == '}') {
    network_json.pop_back();
    if (pinned_audio_host()) {
      try {
        network_json += "," + network_core_json(read_network_core_config()) + "}";
        network_core_available = true;
      } catch (...) {
        append_adapter_diagnostic("pinned Networking settings query failed");
        network_json +=
            ",\"proxy\":{\"supported\":false,\"mode\":null,"
            "\"manualAddressConfigured\":false,\"reason\":" +
            json_string_value(
                "foobar configStore did not expose the pinned Networking allowlist") +
            "},\"radioSongTitles\":{\"supported\":false,\"enabled\":false,"
            "\"reason\":" +
            json_string_value(
                "foobar configStore did not expose the pinned Networking allowlist") +
            "}}";
      }
    } else {
      network_json +=
          ",\"proxy\":{\"supported\":false,\"mode\":null,"
          "\"manualAddressConfigured\":false,\"reason\":" +
          json_string_value(
              "Networking writes are pinned to foobar2000 2.25.10") +
          "},\"radioSongTitles\":{\"supported\":false,\"enabled\":false,"
          "\"reason\":" +
          json_string_value(
              "Networking writes are pinned to foobar2000 2.25.10") +
          "}}";
    }
  }

  const bool version_sensitive_write = pinned_audio_host();
  const auto access = [&](bool read, bool write, std::string_view reason = {}) {
    auto value = "{\"read\":" + std::string(read ? "true" : "false") +
                 ",\"write\":" + std::string(write ? "true" : "false");
    if (!reason.empty()) {
      value += ",\"reason\":" + json_string_value(reason);
    }
    value.push_back('}');
    return value;
  };
  const auto version_reason = version_sensitive_write
                                  ? std::string_view{}
                                  : std::string_view{
                                        "版本敏感写入仅支持 foobar2000 2.25.10"};
  const auto unavailable_reason = [](bool available,
                                     std::string_view unavailable,
                                     std::string_view fallback = {}) {
    return available ? fallback : unavailable;
  };
  const auto group_access =
      "{\"output\":" +
      access(output_available, output_available,
             unavailable_reason(output_available,
                                "foobar 输出设置服务当前不可用")) +
      ",\"dsp\":" +
      access(dsp_available, dsp_available,
             unavailable_reason(dsp_available, "foobar DSP 设置服务当前不可用")) +
      ",\"replayGain\":" +
      access(replay_gain_available, replay_gain_available,
             unavailable_reason(replay_gain_available,
                                "foobar ReplayGain 设置服务当前不可用")) +
      ",\"playback\":" +
      access(playback_available, playback_available,
             unavailable_reason(playback_available,
                                "foobar 播放顺序服务当前不可用")) +
      ",\"buffering\":" +
      access(advanced_available, advanced_available && version_sensitive_write,
             unavailable_reason(advanced_available,
                                "foobar Advanced 设置服务当前不可用",
                                version_reason)) +
      ",\"decoding\":" +
      access(advanced_available || decoders_available,
             advanced_available && version_sensitive_write,
             !advanced_available && !decoders_available
                 ? std::string_view{"foobar 解码器与 Advanced 设置服务当前不可用"}
                 : advanced_available && version_sensitive_write
                       ? std::string_view{
                             "解码器启用与排序由 SDK 只读暴露；Additional settings 可在此编辑"}
                       : version_reason) +
      ",\"network\":" +
      access(advanced_available || network_core_available,
             network_core_available ||
                 (advanced_available && version_sensitive_write),
             !advanced_available && !network_core_available
                 ? std::string_view{"foobar 网络设置服务当前不可用"}
                 : version_sensitive_write ? std::string_view{}
                                           : version_reason) +
      ",\"advanced\":" +
      access(advanced_available, advanced_available && version_sensitive_write,
             unavailable_reason(advanced_available,
                                "foobar Advanced 设置服务当前不可用",
                                version_reason)) +
      ",\"components\":" +
      access(components_available, false,
             components_available ? "组件清单在本轮只读"
                                  : "foobar 组件枚举服务当前不可用") +
      "}";

  std::vector<std::string> capabilities{"host.openPreferences"};
  const bool any_read = output_available || dsp_available ||
                        replay_gain_available || playback_available ||
                        advanced_available || components_available ||
                        decoders_available || native_preferences_available ||
                        network_core_available;
  const bool any_write = output_available || dsp_available ||
                         replay_gain_available || playback_available ||
                         network_core_available ||
                         (advanced_available && version_sensitive_write);
  if (any_read) {
    capabilities.emplace_back("audio.read");
    capabilities.emplace_back("audio.settings.read");
  }
  if (any_write) {
    capabilities.emplace_back("audio.write");
    capabilities.emplace_back("audio.settings.write");
  }
  if (output_available) capabilities.emplace_back("audio.output");
  if (dsp_available) capabilities.emplace_back("audio.dsp");
  if (replay_gain_available) {
    capabilities.emplace_back("audio.replaygain");
    capabilities.emplace_back("audio.replayGain");
  }
  if (playback_available) {
    capabilities.emplace_back("audio.playbackOrder");
    capabilities.emplace_back("audio.playback");
  }
  if (advanced_available) {
    capabilities.emplace_back("audio.buffering");
    capabilities.emplace_back("audio.advanced");
  }
  if (advanced_available || network_core_available) {
    capabilities.emplace_back("audio.network");
  }
  if (advanced_available || decoders_available) {
    capabilities.emplace_back("audio.decoding");
  }
  if (decoders_available) {
    capabilities.emplace_back("audio.decoding.inventory");
  }
  if (components_available) capabilities.emplace_back("audio.components");
  if (native_preferences_available) {
    capabilities.emplace_back("host.preferences.catalog");
  }

  auto result = "{\"schemaVersion\":2,\"revision\":" +
         std::to_string(audio_settings_revision_) +
         ",\"capabilities\":" + string_array_json(capabilities) +
         ",\"groupAccess\":" + group_access +
         ",\"output\":" + output_json + ",\"dsp\":" + dsp_json +
         ",\"replayGain\":" + replay_gain_json +
         ",\"playback\":" + playback_order_json +
         ",\"buffering\":" + buffering_json +
         ",\"decoding\":" + decoding_json +
         ",\"network\":" + network_json +
         ",\"advanced\":" + advanced_json +
         ",\"components\":" + components +
         ",\"nativePreferences\":" + native_preferences + "}";
  constexpr std::string_view safe_read_only_result =
      "{\"schemaVersion\":2,\"revision\":0,\"capabilities\":[\"host.openPreferences\"],"
      "\"groupAccess\":{},"
      "\"output\":{\"devices\":[],\"current\":{\"outputId\":null,"
      "\"deviceId\":null,\"bufferMs\":0,\"bitDepth\":0,\"dither\":false,"
      "\"fades\":false,\"mode\":null},\"supports\":{}},"
      "\"dsp\":{\"chain\":[],\"available\":[],\"presets\":[]},"
      "\"replayGain\":{\"sourceMode\":\"none\",\"processingMode\":\"none\","
      "\"preampWithoutRgDb\":0,\"preampWithRgDb\":0,"
      "\"constraints\":{\"preampWithoutRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1},"
      "\"preampWithRgDb\":{\"min\":-120,\"max\":120,\"step\":0.1}}},"
      "\"playback\":{\"orders\":[],\"activeOrderId\":null,\"entries\":[]},"
      "\"buffering\":{\"entries\":[]},\"decoding\":{\"entries\":[],\"decoders\":[]},"
      "\"network\":{\"entries\":[]},\"advanced\":{\"entries\":[]},"
      "\"components\":[],\"nativePreferences\":[]}";
  return validated_audio_fragment(
      "complete snapshot", std::move(result), safe_read_only_result);
}

void FoobarAdapter::on_audio_settings_changed(std::string_view source) {
  if (suppress_audio_events_) {
    return;
  }
  ++audio_settings_revision_;
  if (auto* bridge = host()) {
    try {
      static_cast<void>(bridge->publish_event(
          "audio.settingsChanged",
          "{\"source\":\"" + escape_json_string(source) +
              "\",\"revision\":" + std::to_string(audio_settings_revision_) +
              ",\"settings\":" + audio_settings_json() + "}"));
    } catch (...) {
      append_adapter_diagnostic("audio settings event publication failed");
    }
  }
}

void FoobarAdapter::handle_audio_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if PHOOBARIUM_SDK_ENABLE_AUDIO_ADAPTER
  if (request.method == "audio.getSpectrum") {
    const auto band_count = std::clamp<std::size_t>(
        integer_param(request.params_json, "bands", 48, 96), 16, 96);
    auto fft_size = integer_param(request.params_json, "fftSize", 1024, 4096);
    if (fft_size < 256 || (fft_size & (fft_size - 1)) != 0) {
      fft_size = 1024;
    }

    const auto respond_frame = [&](bool available, unsigned sample_rate,
                                   const std::vector<double>& values) {
      std::string json = "{\"available\":";
      json += available ? "true" : "false";
      json += ",\"bands\":[";
      for (std::size_t index = 0; index < values.size(); ++index) {
        if (index != 0) {
          json.push_back(',');
        }
        json += json_number(std::clamp(values[index], 0.0, 1.0));
      }
      json += "],\"sampleRate\":" + std::to_string(sample_rate);
      json += ",\"fftSize\":" + std::to_string(fft_size) + "}";
      bridge->respond(request.id, json);
    };

    try {
      std::vector<double> values(band_count, 0.0);
      if (callbacks_ == nullptr) {
        respond_frame(false, 0, values);
        return;
      }
      if (!callbacks_->spectrum.is_valid()) {
        visualisation_manager::get()->create_stream(
            callbacks_->spectrum, visualisation_manager::KStreamFlagNewFFT);
      }

      double absolute_time = 0;
      audio_chunk_impl spectrum;
      if (!callbacks_->spectrum->get_absolute_time(absolute_time) ||
          !callbacks_->spectrum->get_spectrum_absolute(
              spectrum, std::max(0.0, absolute_time - 0.045),
              static_cast<unsigned>(fft_size))) {
        respond_frame(false, 0, values);
        return;
      }

      const auto sample_rate = spectrum.get_sample_rate();
      const auto channels = spectrum.get_channels();
      const auto bin_count = spectrum.get_sample_count();
      const auto* data = spectrum.get_data();
      if (sample_rate == 0 || channels == 0 || bin_count <= 1 || data == nullptr) {
        respond_frame(false, 0, values);
        return;
      }

      const auto minimum_frequency = 32.0;
      const auto maximum_frequency =
          std::min(18'000.0, static_cast<double>(sample_rate) / 2.0);
      const auto frequency_ratio = maximum_frequency / minimum_frequency;
      for (std::size_t band = 0; band < band_count; ++band) {
        const auto low_frequency = minimum_frequency * std::pow(
            frequency_ratio, static_cast<double>(band) / band_count);
        const auto high_frequency = minimum_frequency * std::pow(
            frequency_ratio, static_cast<double>(band + 1) / band_count);
        const auto first_bin = std::min<std::size_t>(
            bin_count - 1,
            std::max<std::size_t>(
                1, static_cast<std::size_t>(std::floor(
                       low_frequency * fft_size / sample_rate))));
        const auto last_bin = std::min<std::size_t>(
            bin_count,
            std::max<std::size_t>(
                first_bin + 1, static_cast<std::size_t>(std::ceil(
                                   high_frequency * fft_size / sample_rate))));

        double peak = 0;
        for (std::size_t bin = first_bin; bin < last_bin; ++bin) {
          for (unsigned channel = 0; channel < channels; ++channel) {
            peak = std::max(
                peak,
                std::abs(static_cast<double>(data[bin * channels + channel])));
          }
        }
        values[band] = peak;
      }

      respond_frame(true, sample_rate, values);
    } catch (const std::exception&) {
      append_adapter_diagnostic("audio spectrum read failed");
      respond_frame(false, 0, std::vector<double>(band_count, 0.0));
    } catch (...) {
      append_adapter_diagnostic("audio spectrum read failed");
      respond_frame(false, 0, std::vector<double>(band_count, 0.0));
    }
    return;
  }
  // Rollback state is owned by this request invocation rather than the
  // inner apply block so both validation and service exceptions can restore
  // a partially applied draft from their catch handlers.
  outputCoreConfig_t previous_output{};
  bool have_previous_output = false;
  outputCoreConfig_t requested_output{};
  bool have_requested_output = false;
  FadingTimingsConfig previous_fading_timings{};
  bool have_previous_fading_timings = false;
  FadingTimingsConfig requested_fading_timings{};
  bool have_requested_fading_timings = false;
#ifdef FOOBAR2000_HAVE_DSP
  dsp_chain_config_impl previous_dsp;
  bool have_previous_dsp = false;
  dsp_chain_config_impl requested_dsp;
  bool have_requested_dsp = false;
  std::size_t previous_dsp_selected_preset = 0;
  bool have_previous_dsp_selected_preset = false;
  std::size_t requested_dsp_selected_preset = 0;
  bool have_requested_dsp_selected_preset = false;
#endif
  t_replaygain_config previous_replay_gain;
  bool have_previous_replay_gain = false;
  t_replaygain_config requested_replay_gain;
  bool have_requested_replay_gain = false;
  t_size previous_playback_order = 0;
  bool have_previous_playback_order = false;
  t_size requested_playback_order = 0;
  bool have_requested_playback_order = false;
  NetworkCoreConfig previous_network_core{};
  bool have_previous_network_core = false;
  NetworkCoreConfig requested_network_core{};
  bool have_requested_network_core = false;
  std::vector<AdvancedMutation> advanced_mutations;
  bool commit_started = false;
  const auto rollback = [&]() noexcept {
    if (!commit_started) {
      return true;
    }
    bool rolled_back = true;
    const auto attempt = [&](const auto& operation) {
      try {
        operation();
      } catch (...) {
        rolled_back = false;
      }
    };
    if (have_previous_output) {
      attempt([&]() {
        static_api_ptr_t<output_manager_v2> manager;
        manager->setCoreConfig(previous_output);
      });
    }
    if (have_previous_fading_timings) {
      attempt([&]() { write_fading_timings(previous_fading_timings); });
    }
    if (have_previous_network_core) {
      attempt([&]() { write_network_core_config(previous_network_core); });
    }
    if (have_previous_playback_order) {
      attempt([&]() {
        static_api_ptr_t<playlist_manager> manager;
        manager->playback_order_set_active(previous_playback_order);
      });
    }
#ifdef FOOBAR2000_HAVE_DSP
    if (have_previous_dsp_selected_preset) {
      attempt([&]() {
        static_api_ptr_t<dsp_config_manager_v2> manager;
        manager->select_preset(previous_dsp_selected_preset);
      });
    }
    if (have_previous_dsp) {
      attempt([&]() {
        static_api_ptr_t<dsp_config_manager> manager;
        manager->set_core_settings(previous_dsp);
      });
    }
#endif
    if (have_previous_replay_gain) {
      attempt([&]() {
        static_api_ptr_t<replaygain_manager_v2> manager;
        manager->set_core_settings(previous_replay_gain);
      });
    }
    if (!rollback_advanced_mutations(advanced_mutations)) {
      rolled_back = false;
    }

    // A rollback is only reported as successful after every touched service
    // reads back its exact preimage.
    if (have_previous_output) {
      attempt([&]() {
        static_api_ptr_t<output_manager_v2> manager;
        const auto current = manager->getCoreConfig();
        if (current.m_output != previous_output.m_output ||
            current.m_device != previous_output.m_device ||
            std::abs(current.m_buffer_length - previous_output.m_buffer_length) >
                0.000001 ||
            current.m_flags != previous_output.m_flags ||
            current.m_bitDepth != previous_output.m_bitDepth) {
          throw std::runtime_error("output rollback readback mismatch");
        }
      });
    }
    if (have_previous_fading_timings) {
      attempt([&]() {
        if (read_fading_timings().values != previous_fading_timings.values) {
          throw std::runtime_error("Fading timing rollback readback mismatch");
        }
      });
    }
    if (have_previous_network_core) {
      attempt([&]() {
        if (!(read_network_core_config() == previous_network_core)) {
          throw std::runtime_error("Networking rollback readback mismatch");
        }
      });
    }
    if (have_previous_playback_order) {
      attempt([&]() {
        static_api_ptr_t<playlist_manager> manager;
        if (manager->playback_order_get_active() != previous_playback_order) {
          throw std::runtime_error("playback rollback readback mismatch");
        }
      });
    }
#ifdef FOOBAR2000_HAVE_DSP
    if (have_previous_dsp_selected_preset) {
      attempt([&]() {
        static_api_ptr_t<dsp_config_manager_v2> manager;
        if (manager->get_selected_preset() != previous_dsp_selected_preset) {
          throw std::runtime_error("DSP preset rollback readback mismatch");
        }
      });
    }
    if (have_previous_dsp) {
      attempt([&]() {
        static_api_ptr_t<dsp_config_manager> manager;
        dsp_chain_config_impl current;
        manager->get_core_settings(current);
        if (current != previous_dsp) {
          throw std::runtime_error("DSP rollback readback mismatch");
        }
      });
    }
#endif
    if (have_previous_replay_gain) {
      attempt([&]() {
        static_api_ptr_t<replaygain_manager_v2> manager;
        t_replaygain_config current;
        manager->get_core_settings(current);
        if (current != previous_replay_gain) {
          throw std::runtime_error("ReplayGain rollback readback mismatch");
        }
      });
    }
    attempt([&]() {
      if (!advanced_mutations_match_preimage(advanced_mutations)) {
        throw std::runtime_error("Advanced rollback readback mismatch");
      }
    });
    return rolled_back;
  };
  try {
    if (request.method == "audio.getSettings") {
      bridge->respond(request.id, audio_settings_json());
      return;
    }
    if (request.method == "audio.openPreferences") {
      RequestEnvelope preferences = request;
      preferences.method = "host.openPreferences";
      handle_host_request(preferences);
      return;
    }
    if (request.method != "audio.applySettings") {
      bridge->fail(
          request.id, ErrorCode::UnknownMethod,
          "supported audio methods are getSpectrum, getSettings, applySettings and openPreferences");
      return;
    }

    auto requested_revision = number_param(request.params_json, "revision");
    if (!requested_revision) {
      requested_revision = number_param(request.params_json, "baseRevision");
    }
    if (!requested_revision || *requested_revision < 0 ||
        std::floor(*requested_revision) != *requested_revision ||
        static_cast<std::uint64_t>(*requested_revision) !=
            audio_settings_revision_) {
      bridge->fail(
          request.id, ErrorCode::StateConflict,
          "audio settings revision is stale",
          "{\"currentRevision\":" +
              std::to_string(audio_settings_revision_) +
              ",\"settings\":" + audio_settings_json() + "}");
      return;
    }

    auto settings = raw_value_param(request.params_json, "draft");
    if (!settings) {
      settings = raw_value_param(request.params_json, "settings");
    }
    const auto settings_value = settings.value_or(std::string_view(request.params_json));

    // Resolve every Advanced GUID, enforce the relevant-branch allowlist and
    // validate its preimage before any SDK service is mutated. Pinned
    // Networking configStore values are validated separately below.
    advanced_mutations = prepare_advanced_mutations(settings_value);
    std::string restart_required{"none"};
    for (const auto& mutation : advanced_mutations) {
      restart_required = stronger_restart_requirement(
          std::move(restart_required), mutation.preferences_flags);
    }
    std::vector<std::string> applied_groups;
    for (const auto group : {"output", "replayGain", "dsp", "playback",
                             "buffering", "decoding", "network", "advanced"}) {
      if (raw_value_param(settings_value, group)) {
        applied_groups.emplace_back(group);
      }
    }
    if (!raw_value_param(settings_value, "playback") &&
        raw_value_param(settings_value, "playbackOrder")) {
      applied_groups.emplace_back("playback");
    }
    if (raw_value_param(settings_value, "components")) {
      throw AudioApplyError(
          ErrorCode::InvalidParams, "components is a read-only settings group");
    }
    if (applied_groups.empty()) {
      throw AudioApplyError(
          ErrorCode::InvalidParams,
          "audio settings apply requires at least one supported complete group");
    }

    const bool wants_output = raw_value_param(settings_value, "output").has_value();
    const bool wants_dsp = raw_value_param(settings_value, "dsp").has_value();
    const bool wants_replay_gain =
        raw_value_param(settings_value, "replayGain").has_value();
    const bool wants_playback =
        raw_value_param(settings_value, "playback").has_value() ||
        raw_value_param(settings_value, "playbackOrder").has_value();
    bool wants_network_core = false;
    if (const auto network = raw_value_param(settings_value, "network")) {
      wants_network_core = raw_value_param(*network, "proxy").has_value() ||
                           raw_value_param(*network, "radioSongTitles").has_value();
    }
    bool wants_fading_timings = false;
    if (const auto output = raw_value_param(settings_value, "output")) {
      if (const auto timings = raw_value_param(*output, "fadingTimings")) {
        wants_fading_timings =
            raw_value_param(*timings, "pauseStop").has_value() ||
            raw_value_param(*timings, "seek").has_value() ||
            raw_value_param(*timings, "manualTrackChange").has_value();
      }
    }

    // Capture every touched SDK service before applying the draft. Failure to
    // obtain a required preimage aborts the whole transaction; we never apply a
    // group that cannot be restored.
    if (wants_output) {
      static_api_ptr_t<output_manager_v2> manager;
      manager->getCoreConfig(previous_output);
      have_previous_output = true;
    }
    if (wants_fading_timings) {
      if (!pinned_audio_host()) {
        throw AudioApplyError(
            ErrorCode::UnsupportedVersion,
            "Fading timing writes are pinned to foobar2000 2.25.10");
      }
      previous_fading_timings = read_fading_timings();
      have_previous_fading_timings = true;
    }
#ifdef FOOBAR2000_HAVE_DSP
    if (wants_dsp) {
      static_api_ptr_t<dsp_config_manager> chain_manager;
      chain_manager->get_core_settings(previous_dsp);
      have_previous_dsp = true;
      static_api_ptr_t<dsp_config_manager_v2> preset_manager;
      previous_dsp_selected_preset = preset_manager->get_selected_preset();
      have_previous_dsp_selected_preset = true;
    }
#else
    if (wants_dsp) {
      throw AudioApplyError(
          ErrorCode::UnsupportedVersion,
          "this Bridge build does not expose typed DSP settings");
    }
#endif
    if (wants_replay_gain) {
      static_api_ptr_t<replaygain_manager_v2> manager;
      manager->get_core_settings(previous_replay_gain);
      have_previous_replay_gain = true;
    }
    if (wants_playback) {
      static_api_ptr_t<playlist_manager> manager;
      previous_playback_order = manager->playback_order_get_active();
      have_previous_playback_order = true;
    }
    if (wants_network_core) {
      if (!pinned_audio_host()) {
        throw AudioApplyError(
            ErrorCode::UnsupportedVersion,
            "Networking writes are pinned to foobar2000 2.25.10");
      }
      previous_network_core = read_network_core_config();
      have_previous_network_core = true;
    }

    const auto prepare_output = [&]() {
      if (const auto output = raw_value_param(settings_value, "output")) {
        auto config = previous_output;
        static_api_ptr_t<output_manager_v2> manager;
        const auto current_value = raw_value_param(*output, "current");
        const auto current = current_value.value_or(*output);
        auto output_id = string_param(current, "outputId");
        if (!output_id) {
          output_id = string_param(current, "output");
        }
        auto device_id = string_param(current, "deviceId");
        if (!device_id) {
          device_id = string_param(current, "device");
        }
        if (output_id) {
          const auto parsed = parse_guid(*output_id);
          if (!parsed) {
            throw AudioApplyError(ErrorCode::InvalidParams, "outputId is not a GUID");
          }
          config.m_output = *parsed;
        }
        if (device_id) {
          const auto parsed = parse_guid(*device_id);
          if (!parsed) {
            throw AudioApplyError(ErrorCode::InvalidParams, "deviceId is not a GUID");
          }
          config.m_device = *parsed;
        }
        bool device_pair_found = false;
        manager->listDevices([&](const char*, const GUID& candidate_output,
                                 const GUID& candidate_device) {
          if (candidate_output == config.m_output &&
              candidate_device == config.m_device) {
            device_pair_found = true;
          }
        });
        if (!device_pair_found) {
          throw AudioApplyError(
              ErrorCode::NotFound,
              "outputId and deviceId do not identify an available output device");
        }
        auto buffer = number_param(current, "bufferMs");
        const bool buffer_is_ms = buffer.has_value();
        if (!buffer) {
          buffer = number_param(current, "bufferLength");
        }
        if (buffer) {
          const auto milliseconds = *buffer * (buffer_is_ms ? 1.0 : 1000.0);
          const auto rounded_milliseconds = std::round(milliseconds);
          if (!std::isfinite(milliseconds) ||
              std::abs(milliseconds - rounded_milliseconds) > 0.000001 ||
              rounded_milliseconds < static_cast<double>(kOutputBufferMinimumMs) ||
              rounded_milliseconds > static_cast<double>(kOutputBufferMaximumMs) ||
              static_cast<std::int64_t>(rounded_milliseconds) %
                      kOutputBufferStepMs !=
                  0) {
            throw AudioApplyError(
                ErrorCode::InvalidParams,
                "buffer length must be 50..30000 ms in 10 ms steps");
          }
          config.m_buffer_length = milliseconds / 1000.0;
        }
        if (const auto value = number_or_string_param(current, "bitDepth")) {
          if (!std::isfinite(*value) || *value < 0 || *value > 64 ||
              std::floor(*value) != *value) {
            throw AudioApplyError(ErrorCode::InvalidParams, "bitDepth is invalid");
          }
          if (static_cast<std::uint32_t>(*value) != previous_output.m_bitDepth) {
            if (*value != 16 && *value != 24 && *value != 32) {
              throw AudioApplyError(ErrorCode::InvalidParams, "bitDepth is invalid");
            }
            const auto entry = output_entry::g_find(config.m_output);
            if ((entry->get_config_flags_compat() &
                 output_entry::flag_needs_bitdepth_config) == 0) {
              throw AudioApplyError(
                  ErrorCode::InvalidParams,
                  "the selected output module does not expose bit-depth configuration");
            }
          }
          config.m_bitDepth = static_cast<std::uint32_t>(*value);
        }
        if (const auto value = boolean_value_param(current, "dither")) {
          const bool previous_dither =
              (previous_output.m_flags & outputCoreConfig_t::flagUseDither) != 0;
          if (*value != previous_dither) {
            const auto entry = output_entry::g_find(config.m_output);
            if ((entry->get_config_flags_compat() &
                 output_entry::flag_needs_dither_config) == 0) {
              throw AudioApplyError(
                  ErrorCode::InvalidParams,
                  "the selected output module does not expose dither configuration");
            }
          }
          config.m_flags = *value
                               ? config.m_flags | outputCoreConfig_t::flagUseDither
                               : config.m_flags & ~outputCoreConfig_t::flagUseDither;
        }
        if (const auto value = boolean_value_param(current, "fades")) {
          config.m_flags = *value
                               ? config.m_flags | outputCoreConfig_t::flagUseFades
                               : config.m_flags & ~outputCoreConfig_t::flagUseFades;
        }
        if (wants_fading_timings) {
          const auto timings = raw_value_param(*output, "fadingTimings");
          if (!timings) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "output.fadingTimings is required");
          }
          auto requested = previous_fading_timings;
          const auto parse_pair = [&](std::string_view name,
                                      std::size_t first_index) {
            const auto pair = raw_value_param(*timings, name);
            if (!pair) {
              throw AudioApplyError(
                  ErrorCode::InvalidParams,
                  "output.fadingTimings requires all three event rows");
            }
            for (const auto [field, offset] :
                 {std::pair<std::string_view, std::size_t>{"fadeInMs", 0},
                  std::pair<std::string_view, std::size_t>{"fadeOutMs", 1}}) {
              const auto value = number_param(*pair, field);
              if (!value || !std::isfinite(*value) || std::floor(*value) != *value ||
                  *value < static_cast<double>(kFadingMinimumMs) ||
                  *value > static_cast<double>(kFadingMaximumMs)) {
                throw AudioApplyError(
                    ErrorCode::InvalidParams,
                    "Fading durations must be whole milliseconds from 0 through 10000");
              }
              const auto milliseconds = static_cast<std::int64_t>(*value);
              if (!valid_fading_duration(milliseconds)) {
                throw AudioApplyError(
                    ErrorCode::InvalidParams,
                    "Fading durations must use 10 millisecond steps");
              }
              requested.values[first_index + offset] = milliseconds;
            }
          };
          parse_pair("pauseStop", 0);
          parse_pair("seek", 2);
          parse_pair("manualTrackChange", 4);
          requested_fading_timings = requested;
          have_requested_fading_timings = true;
        }
        requested_output = config;
        have_requested_output = true;
      }
    };

    const auto prepare_replay_gain = [&]() {
      if (const auto replay_gain = raw_value_param(settings_value, "replayGain")) {
        auto config = previous_replay_gain;
        auto source_mode = number_param(*replay_gain, "sourceMode");
        if (!source_mode) {
          const auto mode = string_param(*replay_gain, "sourceMode");
          if (mode) {
            if (*mode == "track") {
              source_mode = 1.0;
            } else if (*mode == "album") {
              source_mode = 2.0;
            } else if (*mode == "byPlaybackOrder") {
              source_mode = 3.0;
            } else if (*mode == "none") {
              source_mode = 0.0;
            } else {
              throw AudioApplyError(
                  ErrorCode::InvalidParams, "replayGain.sourceMode is invalid");
            }
          }
        }
        if (source_mode.has_value()) {
          if (*source_mode < 0 || std::floor(*source_mode) != *source_mode || *source_mode > 3) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "replayGain.sourceMode is invalid");
          }
          config.m_source_mode = static_cast<t_replaygain_config::t_source_mode>(*source_mode);
        }
        auto processing_mode = number_param(*replay_gain, "processingMode");
        if (!processing_mode) {
          const auto mode = string_param(*replay_gain, "processingMode");
          if (mode) {
            if (*mode == "gain") {
              processing_mode = 1.0;
            } else if (*mode == "gainAndPeak") {
              processing_mode = 2.0;
            } else if (*mode == "peak") {
              processing_mode = 3.0;
            } else if (*mode == "none") {
              processing_mode = 0.0;
            } else {
              throw AudioApplyError(
                  ErrorCode::InvalidParams, "replayGain.processingMode is invalid");
            }
          }
        }
        if (processing_mode.has_value()) {
          if (*processing_mode < 0 || std::floor(*processing_mode) != *processing_mode || *processing_mode > 3) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "replayGain.processingMode is invalid");
          }
          config.m_processing_mode =
              static_cast<t_replaygain_config::t_processing_mode>(*processing_mode);
        }
        auto preamp_without = number_param(*replay_gain, "preampWithoutRgDb");
        if (!preamp_without) {
          preamp_without = number_param(*replay_gain, "preampWithoutRg");
        }
        if (preamp_without) {
          const auto value = *preamp_without;
          if (!std::isfinite(value) || value < -120 || value > 120) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "replayGain.preampWithoutRg is invalid");
          }
          config.m_preamp_without_rg = static_cast<float>(value);
        }
        auto preamp_with = number_param(*replay_gain, "preampWithRgDb");
        if (!preamp_with) {
          preamp_with = number_param(*replay_gain, "preampWithRg");
        }
        if (preamp_with) {
          const auto value = *preamp_with;
          if (!std::isfinite(value) || value < -120 || value > 120) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "replayGain.preampWithRg is invalid");
          }
          config.m_preamp_with_rg = static_cast<float>(value);
        }
        requested_replay_gain = config;
        have_requested_replay_gain = true;
      }
    };

#ifdef FOOBAR2000_HAVE_DSP
    const auto prepare_dsp = [&]() {
      if (const auto dsp = raw_value_param(settings_value, "dsp")) {
      auto preset_index = number_param(*dsp, "selectedPreset");
      if (!preset_index) {
        if (const auto presets = raw_value_param(*dsp, "presets")) {
          for (const auto preset : object_array_values(*presets)) {
            if (boolean_param(preset, "selected")) {
              preset_index = number_param(preset, "index");
              break;
            }
          }
        }
      }
      if (preset_index) {
        static_api_ptr_t<dsp_config_manager_v2> manager_v2;
        const auto count = manager_v2->get_preset_count();
        if (*preset_index < 0 || std::floor(*preset_index) != *preset_index ||
            static_cast<std::size_t>(*preset_index) >= count) {
          throw AudioApplyError(ErrorCode::InvalidParams, "selectedPreset is invalid");
        }
        requested_dsp_selected_preset =
            static_cast<std::size_t>(*preset_index);
        have_requested_dsp_selected_preset = true;
      }
      if (const auto chain_value = raw_value_param(*dsp, "chain")) {
        dsp_chain_config_impl chain;
        const auto objects = object_array_values(*chain_value);
        if (chain_value->size() > 2 && objects.empty()) {
          throw AudioApplyError(ErrorCode::InvalidParams, "dsp.chain is invalid");
        }
        for (const auto object : objects) {
          if (!boolean_value_param(object, "enabled").value_or(true)) {
            // Disabled entries are deliberately omitted from the rebuilt
            // chain. This is the stable deletion/disable operation; no opaque
            // third-party payload needs to cross the Bridge.
            continue;
          }

          const auto existing = string_param(object, "existing");
          const auto default_owner = string_param(object, "default");
          auto owner = string_param(object, "ownerId");
          if (!owner) {
            owner = string_param(object, "owner");
          }
          if (!owner) {
            owner = string_param(object, "guid");
          }
          const auto legacy_data = string_param(object, "data");
          if (!owner && !default_owner && !existing && !legacy_data) {
            throw AudioApplyError(ErrorCode::InvalidParams, "dsp chain entry is invalid");
          }
          dsp_preset_impl preset;
          if (existing) {
            const auto separator = existing->rfind('#');
            if (separator == std::string::npos || separator + 1 >= existing->size()) {
              throw AudioApplyError(ErrorCode::InvalidParams, "dsp existing marker is invalid");
            }
            std::size_t previous_index{};
            const auto parsed_index = std::from_chars(
                existing->data() + separator + 1,
                existing->data() + existing->size(),
                previous_index);
            if (parsed_index.ec != std::errc{} ||
                parsed_index.ptr != existing->data() + existing->size() ||
                previous_index >= previous_dsp.get_count()) {
              throw AudioApplyError(ErrorCode::NotFound, "dsp existing marker was not found");
            }
            preset = dsp_preset_impl(previous_dsp.get_item(previous_index));
            if (owner) {
              const auto parsed_owner = parse_guid(*owner);
              if (!parsed_owner || *parsed_owner != preset.get_owner()) {
                throw AudioApplyError(ErrorCode::InvalidParams, "dsp existing owner does not match");
              }
            }
          } else {
            const auto owner_text = default_owner ? *default_owner : owner.value_or("");
            const auto parsed_owner = parse_guid(owner_text);
            if (!parsed_owner) {
              throw AudioApplyError(ErrorCode::InvalidParams, "dsp default owner is invalid");
            }
            if (default_owner) {
              if (!dsp_entry::g_get_default_preset(preset, *parsed_owner)) {
                throw AudioApplyError(ErrorCode::NotFound, "dsp default owner was not found");
              }
            } else if (legacy_data) {
              const auto parsed_data = base64_decode(*legacy_data);
              if (!parsed_data) {
                throw AudioApplyError(ErrorCode::InvalidParams, "dsp chain entry data is invalid");
              }
              preset.set_owner(*parsed_owner);
              preset.set_data(parsed_data->data(), parsed_data->size());
            } else {
              throw AudioApplyError(
                  ErrorCode::InvalidParams, "dsp chain entry has no stable marker");
            }
          }
          std::optional<std::vector<double>> requested_equalizer;
          const bool has_flat_equalizer =
              raw_value_param(object, "equalizerBands").has_value();
          bool has_nested_equalizer = false;
          if (has_flat_equalizer) {
            requested_equalizer =
                number_array_param(object, "equalizerBands", 18);
          } else if (const auto parameters = raw_value_param(object, "params")) {
            if (raw_value_param(*parameters, "bands")) {
              has_nested_equalizer = true;
              requested_equalizer = number_array_param(*parameters, "bands", 18);
            } else if (raw_value_param(*parameters, "eqBands")) {
              has_nested_equalizer = true;
              requested_equalizer =
                  number_array_param(*parameters, "eqBands", 18);
            }
          }
          if ((has_flat_equalizer || has_nested_equalizer) &&
              !requested_equalizer) {
            throw AudioApplyError(
                ErrorCode::InvalidParams,
                "equalizerBands must be an array of 18 finite numbers");
          }
          if (requested_equalizer) {
            if (preset.get_owner() != kFoobarEqualizerGuid ||
                requested_equalizer->size() != 18) {
              throw AudioApplyError(
                  ErrorCode::InvalidParams,
                  "18-band parameters are only valid for the built-in Equalizer");
            }
            std::array<unsigned char, 18> data{};
            for (std::size_t band = 0; band < data.size(); ++band) {
              const auto value = (*requested_equalizer)[band];
              if (!std::isfinite(value) || value < -20 || value > 20 ||
                  std::floor(value) != value) {
                throw AudioApplyError(
                    ErrorCode::InvalidParams,
                    "Equalizer gains must be whole decibels from -20 through 20");
              }
              data[band] = static_cast<unsigned char>(20 - static_cast<int>(value));
            }
            preset.set_data(data.data(), data.size());
          }
          chain.add_item(preset);
        }
        requested_dsp.remove_all();
        requested_dsp.add_items(chain);
        have_requested_dsp = true;
      }
      }
    };
#endif

    const auto prepare_playback = [&]() {
      auto playback_order = raw_value_param(settings_value, "playback");
      if (!playback_order) {
        playback_order = raw_value_param(settings_value, "playbackOrder");
      }
      if (playback_order) {
        static_api_ptr_t<playlist_manager> manager;
        const auto count = manager->playback_order_get_count();
        std::optional<std::size_t> index;
        if (const auto value = number_param(*playback_order, "active")) {
          if (*value < 0 || std::floor(*value) != *value ||
              static_cast<std::size_t>(*value) >= count) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "playbackOrder.active is invalid");
          }
          index = static_cast<std::size_t>(*value);
        }
        auto active_id = string_param(*playback_order, "activeOrderId");
        if (!active_id) {
          active_id = string_param(*playback_order, "activeGuid");
        }
        if (active_id) {
          const auto parsed = parse_guid(*active_id);
          if (!parsed) {
            throw AudioApplyError(
                ErrorCode::InvalidParams, "playbackOrder.activeGuid is invalid");
          }
          for (t_size candidate = 0; candidate < count; ++candidate) {
            if (manager->playback_order_get_guid(candidate) == *parsed) {
              index = candidate;
              break;
            }
          }
          if (!index) {
            throw AudioApplyError(
                ErrorCode::NotFound, "playback order mode was not found");
          }
        }
        if (index) {
          requested_playback_order = static_cast<t_size>(*index);
          have_requested_playback_order = true;
        }
      }
    };

    const auto prepare_network = [&]() {
      if (!wants_network_core) return;
      const auto network = raw_value_param(settings_value, "network");
      const auto proxy = network ? raw_value_param(*network, "proxy")
                                 : std::nullopt;
      const auto radio_song_titles =
          network ? raw_value_param(*network, "radioSongTitles")
                  : std::nullopt;
      if (!proxy || !radio_song_titles) {
        throw AudioApplyError(
            ErrorCode::InvalidParams,
            "network requires complete proxy and radioSongTitles settings");
      }
      const auto proxy_mode = string_param(*proxy, "mode");
      const auto radio_enabled =
          boolean_value_param(*radio_song_titles, "enabled");
      if (!proxy_mode || !radio_enabled) {
        throw AudioApplyError(
            ErrorCode::InvalidParams,
            "network proxy.mode and radioSongTitles.enabled are required");
      }

      auto requested = previous_network_core;
      if (*proxy_mode == "none") {
        requested.proxy_mode = kNetworkProxyNone;
      } else if (*proxy_mode == "system") {
        requested.proxy_mode = kNetworkProxySystem;
      } else if (*proxy_mode == "manual") {
        if (!previous_network_core.manual_proxy_address_configured) {
          throw AudioApplyError(
              ErrorCode::InvalidParams,
              "manual proxy mode requires an address configured in foobar's native Networking page");
        }
        requested.proxy_mode = kNetworkProxyManual;
      } else {
        throw AudioApplyError(
            ErrorCode::InvalidParams, "network proxy.mode is invalid");
      }
      requested.radio_song_titles = *radio_enabled;
      requested_network_core = requested;
      have_requested_network_core = true;
    };

    // Phase 1: validate and materialize every typed setting without invoking a
    // setter. Only a completely valid request can proceed to the commit phase.
    prepare_output();
    prepare_replay_gain();
#ifdef FOOBAR2000_HAVE_DSP
    prepare_dsp();
#endif
    prepare_playback();
    prepare_network();

    suppress_audio_events_ = true;
    commit_started = true;

    // Phase 2: deterministic commit order. Output remains last because changing
    // it can rebuild the active playback chain.
    if (have_requested_replay_gain) {
      static_api_ptr_t<replaygain_manager_v2> manager;
      manager->set_core_settings(requested_replay_gain);
    }
#ifdef FOOBAR2000_HAVE_DSP
    if (have_requested_dsp_selected_preset) {
      static_api_ptr_t<dsp_config_manager_v2> manager;
      manager->select_preset(requested_dsp_selected_preset);
    }
    if (have_requested_dsp) {
      static_api_ptr_t<dsp_config_manager> manager;
      manager->set_core_settings(requested_dsp);
    }
#endif
    if (have_requested_playback_order) {
      static_api_ptr_t<playlist_manager> manager;
      manager->playback_order_set_active(requested_playback_order);
    }
    if (have_requested_network_core) {
      write_network_core_config(requested_network_core);
    }
    apply_advanced_mutations(advanced_mutations);
    if (have_requested_fading_timings) {
      write_fading_timings(requested_fading_timings);
    }
    if (have_requested_output) {
      static_api_ptr_t<output_manager_v2> manager;
      manager->setCoreConfig(requested_output);
    }

    // All setters are synchronous on foobar's main thread. A mismatch here is
    // treated exactly like a setter failure: restore every touched preimage and
    // do not advance the optimistic revision.
    if (have_requested_replay_gain) {
      static_api_ptr_t<replaygain_manager_v2> manager;
      t_replaygain_config current;
      manager->get_core_settings(current);
      if (current != requested_replay_gain) {
        throw AudioApplyError(
            ErrorCode::InternalError,
            "ReplayGain settings readback did not match the applied values");
      }
    }
#ifdef FOOBAR2000_HAVE_DSP
    if (have_requested_dsp_selected_preset) {
      static_api_ptr_t<dsp_config_manager_v2> manager;
      if (manager->get_selected_preset() != requested_dsp_selected_preset) {
        throw AudioApplyError(
            ErrorCode::InternalError,
            "DSP preset readback did not match the applied value");
      }
    }
    if (have_requested_dsp) {
      static_api_ptr_t<dsp_config_manager> manager;
      dsp_chain_config_impl current;
      manager->get_core_settings(current);
      if (current != requested_dsp) {
        throw AudioApplyError(
            ErrorCode::InternalError,
            "DSP chain readback did not match the applied values");
      }
    }
#endif
    if (have_requested_playback_order) {
      static_api_ptr_t<playlist_manager> manager;
      if (manager->playback_order_get_active() != requested_playback_order) {
        throw AudioApplyError(
            ErrorCode::InternalError,
            "playback-order readback did not match the applied value");
      }
    }
    if (have_requested_network_core &&
        !(read_network_core_config() == requested_network_core)) {
      throw AudioApplyError(
          ErrorCode::InternalError,
          "Networking settings readback did not match the applied values");
    }
    if (have_requested_output) {
      static_api_ptr_t<output_manager_v2> manager;
      const auto current = manager->getCoreConfig();
      if (current.m_output != requested_output.m_output ||
          current.m_device != requested_output.m_device ||
          std::abs(current.m_buffer_length - requested_output.m_buffer_length) >
              0.000001 ||
          current.m_flags != requested_output.m_flags ||
          current.m_bitDepth != requested_output.m_bitDepth) {
        throw AudioApplyError(
            ErrorCode::InternalError,
            "output settings readback did not match the applied values");
      }
    }
    if (have_requested_fading_timings &&
        read_fading_timings().values != requested_fading_timings.values) {
      throw AudioApplyError(
          ErrorCode::InternalError,
          "Fading timing readback did not match the applied values");
    }
    if (!advanced_mutations_match(advanced_mutations)) {
      throw AudioApplyError(
          ErrorCode::InternalError,
          "Advanced settings readback did not match the applied values");
    }

    suppress_audio_events_ = false;
    ++audio_settings_revision_;
    const auto canonical_settings = audio_settings_json();
    bridge->respond(
        request.id,
        "{\"settings\":" + canonical_settings +
            ",\"appliedGroups\":" + string_array_json(applied_groups) +
            ",\"restartRequired\":" +
            json_string_value(restart_required) + "}");
    static_cast<void>(bridge->publish_event(
        "audio.settingsChanged",
        "{\"source\":\"bridge\",\"revision\":" +
            std::to_string(audio_settings_revision_) +
            ",\"settings\":" + canonical_settings + "}"));
  } catch (const AudioApplyError& error) {
    const auto rolled_back = rollback();
    suppress_audio_events_ = false;
    bridge->fail(
        request.id, error.code(), error.what(),
        "{\"rolledBack\":" + std::string(rolled_back ? "true" : "false") +
            ",\"degraded\":" + std::string(rolled_back ? "false" : "true") + "}");
  } catch (const std::exception& error) {
    const auto rolled_back = rollback();
    suppress_audio_events_ = false;
    bridge->fail(
        request.id, ErrorCode::InternalError, error.what(),
        "{\"rolledBack\":" + std::string(rolled_back ? "true" : "false") +
            ",\"degraded\":" + std::string(rolled_back ? "false" : "true") + "}");
  } catch (...) {
    const auto rolled_back = rollback();
    suppress_audio_events_ = false;
    bridge->fail(
        request.id, ErrorCode::InternalError,
        "foobar audio settings operation failed",
        "{\"rolledBack\":" + std::string(rolled_back ? "true" : "false") +
            ",\"degraded\":" + std::string(rolled_back ? "false" : "true") + "}");
  }
#else
  bridge->fail(request.id, ErrorCode::UnknownMethod, "audio adapter was disabled at component build time");
#endif
}

void FoobarAdapter::on_playback_state_changed(
    std::string_view playback_state_json) {
  if (auto* bridge = host()) {
    static_cast<void>(
        bridge->publish_event("player.changed", playback_state_json));
  }
}

void FoobarAdapter::on_track_changed(std::string_view track_json_value) {
  if (auto* bridge = host()) {
    static_cast<void>(
        bridge->publish_event("track.changed", track_json_value));
  }
}

void FoobarAdapter::on_library_changed(std::string_view library_delta_json) {
  {
    std::scoped_lock lock(snapshot_mutex_);
    snapshot_id_.clear();
    snapshot_items_.clear();
  }
  if (auto* bridge = host()) {
    static_cast<void>(
        bridge->publish_event("library.changed", library_delta_json));
  }
}

void FoobarAdapter::on_artwork_ready(
    std::string_view metadata_json, std::string_view transfer_id,
    std::span<const std::byte> image_bytes) {
  if (auto* bridge = host()) {
    const auto sequence =
        bridge->publish_event("artwork.ready", metadata_json);
    bridge->publish_binary(sequence, transfer_id, image_bytes);
  }
}

void FoobarAdapter::dispatch_to_foobar_main(
    std::function<void()> operation) {
  service_ptr_t<LambdaMainThreadCallback> callback =
      new service_impl_t<LambdaMainThreadCallback>(std::move(operation));
  static_api_ptr_t<main_thread_callback_manager>()->add_callback(callback);
}

IBridgeHost* FoobarAdapter::host() const noexcept {
  std::scoped_lock lock(mutex_);
  return host_;
}

}  // namespace phoobarium::bridge::component
