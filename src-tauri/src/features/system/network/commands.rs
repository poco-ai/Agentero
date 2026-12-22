use crate::core::error::CommandError;
use crate::features::system::network::{diagnose_network, NetworkDoctorReport};

#[tauri::command]
pub async fn doctor_check_network() -> Result<NetworkDoctorReport, CommandError> {
    diagnose_network().await.map_err(CommandError::from)
}
