#include "foobar_adapter.hpp"
#include "foo_foobaka_bridge/session.hpp"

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
#include <fstream>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

#ifndef FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
#define FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER 0
#endif

#ifndef FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
#define FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER 0
#endif

#ifndef FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER
#define FOOBAKA_SDK_ENABLE_ARTWORK_ADAPTER 0
#endif

#ifndef FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
#define FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER 0
#endif

namespace foobaka::bridge::component {
namespace {

void append_adapter_diagnostic(std::string_view message) noexcept {
  try {
    std::ofstream output(
        default_run_directory() / "bridge.log",
        std::ios::binary | std::ios::app);
    output << message << '\n';
  } catch (...) {
  }
}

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

[[nodiscard]] std::optional<std::string> string_param(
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
  position = json.find('"', position + 1);
  if (position == std::string_view::npos) {
    return std::nullopt;
  }
  const auto end = json.find('"', position + 1);
  if (end == std::string_view::npos) {
    return std::nullopt;
  }
  return std::string(json.substr(position + 1, end - position - 1));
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

[[nodiscard]] std::string complete_track_json(
    const metadb_handle_ptr& track, double duration_seconds) {
  if (track.is_empty()) {
    return "null";
  }
  const auto info_ref = track->get_info_ref();
  const auto& info = info_ref->info();
  const auto path = std::string_view(track->get_path());
  const auto duration_ms =
      std::isfinite(duration_seconds) && duration_seconds > 0
          ? static_cast<std::uint64_t>(duration_seconds * 1000.0)
          : 0U;
  return "{\"id\":\"\",\"title\":\"" +
         escape_json_string(metadata_value(info, "TITLE")) +
         "\",\"artist\":\"" +
         escape_json_string(metadata_value(info, "ARTIST")) +
         "\",\"album\":\"" +
         escape_json_string(metadata_value(info, "ALBUM")) +
         "\",\"durationMs\":" + std::to_string(duration_ms) +
         ",\"path\":\"" + escape_json_string(path) +
         "\",\"subsong\":" + std::to_string(track->get_subsong_index()) +
         ",\"artworkUrl\":null,\"trackNumber\":" +
         nullable_integer_metadata(info, "TRACKNUMBER") +
         ",\"discNumber\":" + nullable_integer_metadata(info, "DISCNUMBER") +
         ",\"year\":" + nullable_integer_metadata(info, "DATE") +
         ",\"genre\":" + nullable_string_metadata(info, "GENRE") +
         ",\"favorite\":false}";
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

#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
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
#if FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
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

#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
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

FoobarAdapter::FoobarAdapter() = default;
FoobarAdapter::~FoobarAdapter() = default;

void FoobarAdapter::attach(IBridgeHost& host) {
  {
    std::scoped_lock lock(mutex_);
    host_ = &host;
  }

  // attach() runs during initquit::on_init on foobar's main thread.
  callbacks_ = std::make_unique<SdkCallbacks>();
#if FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
  callbacks_->playback = std::make_unique<SdkCallbacks::Playback>(*this);
#endif
#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
  callbacks_->library = std::make_unique<SdkCallbacks::Library>(*this);
#endif
}

void FoobarAdapter::detach() noexcept {
  // detach() normally runs during initquit::on_quit on foobar's main thread,
  // so dynamic callback helpers unregister before the bridge host is cleared.
  callbacks_.reset();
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
  append_adapter_diagnostic("main-thread request: " + request.method);
  if (request.method.starts_with("player.")) {
    handle_playback_request(request);
    return;
  }
  if (request.method.starts_with("library.")) {
    handle_library_request(request);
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
#if FOOBAKA_SDK_ENABLE_PLAYBACK_ADAPTER
  try {
    static_api_ptr_t<playback_control> control;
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
      std::string result =
          "{\"status\":\"" + std::string(status) + "\",\"track\":";
      result +=
          has_track ? player_track_json(track, duration_seconds) : "null";
      result +=
          ",\"positionMs\":" + std::to_string(position_ms) +
          ",\"durationMs\":" + std::to_string(duration_ms) +
          ",\"volume\":" + json_number(linear_volume) +
          ",\"muted\":" + (control->is_muted() ? "true" : "false") +
          ",\"shuffle\":false,\"repeatMode\":\"off\",\"mock\":false}";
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
#if FOOBAKA_SDK_ENABLE_LIBRARY_ADAPTER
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
        "supported library methods are beginSnapshot and getPage");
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

void FoobarAdapter::handle_playlist_request(const RequestEnvelope& request) {
  auto* bridge = host();
  if (bridge == nullptr) {
    return;
  }
#if FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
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
#if FOOBAKA_SDK_ENABLE_PLAYLIST_ADAPTER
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

}  // namespace foobaka::bridge::component
