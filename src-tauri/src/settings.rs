use crate::error::{ApiError, ApiResult};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub foobar_path: Option<PathBuf>,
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
