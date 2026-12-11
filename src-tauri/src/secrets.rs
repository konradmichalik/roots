// Credentials live in the macOS Keychain, one item per account under the app identifier. The
// frontend decides what an account holds, this module only moves opaque strings.
const SERVICE: &str = "com.roots.time-overview";

fn validate_account(account: &str) -> Result<(), String> {
    if account.trim().is_empty() {
        return Err("Keychain account must not be empty".to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod keychain {
    use super::SERVICE;
    use keyring::{Entry, Error};

    fn entry(account: &str) -> Result<Entry, String> {
        Entry::new(SERVICE, account).map_err(|e| e.to_string())
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        match entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn set(account: &str, value: &str) -> Result<(), String> {
        entry(account)?
            .set_password(value)
            .map_err(|e| e.to_string())
    }

    pub fn delete(account: &str) -> Result<(), String> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod keychain {
    const UNSUPPORTED: &str = "Keychain is not available on this platform";

    pub fn get(_account: &str) -> Result<Option<String>, String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn set(_account: &str, _value: &str) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }

    pub fn delete(_account: &str) -> Result<(), String> {
        Err(UNSUPPORTED.to_string())
    }
}

// Keychain calls block and may wait on a permission prompt, so they stay off the main thread.
async fn run_blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn secret_get(account: String) -> Result<Option<String>, String> {
    validate_account(&account)?;
    run_blocking(move || keychain::get(&account)).await
}

#[tauri::command]
pub async fn secret_set(account: String, value: String) -> Result<(), String> {
    validate_account(&account)?;
    run_blocking(move || keychain::set(&account, &value)).await
}

#[tauri::command]
pub async fn secret_delete(account: String) -> Result<(), String> {
    validate_account(&account)?;
    run_blocking(move || keychain::delete(&account)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_an_empty_account() {
        assert!(validate_account("").is_err());
        assert!(validate_account("   ").is_err());
    }

    #[test]
    fn accepts_a_named_account() {
        assert!(validate_account("jira-configs:abc").is_ok());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn refuses_to_store_anything_without_a_real_keychain() {
        assert!(keychain::set("moco-config", "{}").is_err());
        assert!(keychain::get("moco-config").is_err());
    }

    // Touches the real login keychain, so it only runs on request:
    // cargo test -- --ignored secrets::tests::round_trips_through_the_macos_keychain
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn round_trips_through_the_macos_keychain() {
        let account = format!("roots-test-{}", std::process::id());

        keychain::set(&account, "{\"apiKey\":\"x\"}").unwrap();
        assert_eq!(
            keychain::get(&account).unwrap().as_deref(),
            Some("{\"apiKey\":\"x\"}")
        );
        keychain::delete(&account).unwrap();
        assert_eq!(keychain::get(&account).unwrap(), None);
    }
}
