use crate::error::{ApiError, ApiResult};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    /// Legacy/external foobar2000 path. It is retained only as a migration
    /// source after the managed backend is installed.
    pub foobar_path: Option<PathBuf>,
    pub backend_instance_id: Option<String>,
    pub backend_version: Option<String>,
    pub autoplay_similar: bool,
}

impl AppSettings {
    pub fn load(path: &Path) -> ApiResult<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }

        let bytes = fs::read(path)?;
        serde_json::from_slice(&bytes).map_err(|error| {
            ApiError::new(
                "settings_invalid",
                format!("could not read {}: {error}", path.display()),
            )
        })
    }

    pub fn save(&self, path: &Path) -> ApiResult<()> {
        let parent = path
            .parent()
            .ok_or_else(|| ApiError::new("settings_path_invalid", "settings path has no parent"))?;
        fs::create_dir_all(parent)?;
        let temporary = path.with_extension("json.tmp");
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        if path.exists() {
            fs::remove_file(path)?;
        }
        fs::rename(temporary, path)?;
        Ok(())
    }
}
