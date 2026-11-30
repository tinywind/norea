//! Automatically tested VPN Gate servers. They are stored apart from O-approved files, never
//! carry or change a user verdict, and leave the pool once the IP receives any verdict.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use super::{
    profile_hash, publish_private_file, read_private_file, remove_private_file, validate_ip,
    validate_saved_profile, SavedVpnProfile, MAX_INDEX_BYTES, MAX_PROFILE_BYTES,
};
use crate::plugin_vpn::finder::VpnGateProtocol;

const INDEX_FILE: &str = "index.json";
/// Consecutive worker tunnel failures after which an automatic server retires.
pub(crate) const RETIRE_AFTER_FAILURES: u32 = 3;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AutomaticVpnProfile {
    pub(crate) id: String,
    pub(crate) ip: String,
    pub(crate) protocol: VpnGateProtocol,
    pub(crate) hash: String,
    pub(crate) score: u64,
    pub(crate) tested_at: i64,
    pub(crate) failures: u32,
}

impl AutomaticVpnProfile {
    /// Leases share the saved-profile shape; approval sequence 0 is never used by an approved profile.
    pub(crate) fn lease_profile(&self) -> SavedVpnProfile {
        SavedVpnProfile {
            id: self.id.clone(),
            ip: self.ip.clone(),
            protocol: self.protocol,
            hash: self.hash.clone(),
            approved_at: self.tested_at,
            approval_sequence: 0,
        }
    }
}

pub(crate) struct AutomaticProfileCandidate<'a> {
    pub(crate) ip: &'a str,
    pub(crate) bytes: &'a [u8],
    pub(crate) score: u64,
    pub(crate) tested_at: i64,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomaticIndex {
    version: u8,
    profiles: Vec<AutomaticVpnProfile>,
}

pub(crate) struct AutomaticProfilePool {
    directory: PathBuf,
    index: AutomaticIndex,
}

impl AutomaticProfilePool {
    /// The pool is rediscoverable data: an unreadable index starts an empty pool instead of
    /// disabling approved profiles, and the next publication removes its unindexed files.
    pub(crate) fn open(directory: PathBuf) -> Self {
        let index = read_private_file(&directory.join(INDEX_FILE), MAX_INDEX_BYTES)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<AutomaticIndex>(&bytes).ok())
            .filter(|index| index.version == 1 && valid_entries(&index.profiles))
            .unwrap_or(AutomaticIndex { version: 1, profiles: Vec::new() });
        Self { directory, index }
    }

    pub(crate) fn profiles(&self) -> Vec<AutomaticVpnProfile> {
        let mut profiles = self.index.profiles.clone();
        profiles.sort_by(|left, right| {
            left.failures
                .cmp(&right.failures)
                .then_with(|| right.score.cmp(&left.score))
                .then_with(|| right.tested_at.cmp(&left.tested_at))
        });
        profiles
    }

    pub(crate) fn len(&self) -> usize {
        self.index.profiles.len()
    }

    pub(crate) fn contains_ip(&self, ip: &str) -> bool {
        self.index.profiles.iter().any(|profile| profile.ip == ip)
    }

    /// Drops entries whose IP has any O/X verdict or whose file no longer matches. Returns dropped IPs.
    pub(crate) fn reconcile(&mut self, marked_ips: &HashSet<String>) -> Result<Vec<String>, String> {
        let directory = self.directory.clone();
        let dropped: Vec<String> = self
            .index
            .profiles
            .iter()
            .filter(|profile| marked_ips.contains(&profile.ip) || read_matching(&directory, profile).is_err())
            .map(|profile| profile.ip.clone())
            .collect();
        if !dropped.is_empty() {
            self.index.profiles.retain(|profile| !dropped.contains(&profile.ip));
            self.persist()?;
        }
        Ok(dropped)
    }

    /// Adds a server that passed its test, replacing an older entry for the same IP. Beyond `limit`,
    /// failing and active-batch-excluded entries leave before healthy eligible ones, then lower scores.
    /// Returns the new entry only if retained in the pool, plus every previously stored IP that left.
    pub(crate) fn add(
        &mut self,
        candidate: AutomaticProfileCandidate<'_>,
        limit: usize,
        marked_ips: &HashSet<String>,
        excluded_ips: &HashSet<String>,
    ) -> Result<(Option<AutomaticVpnProfile>, Vec<String>), String> {
        let AutomaticProfileCandidate { ip, bytes, score, tested_at } = candidate;
        if marked_ips.contains(ip) {
            return Err("a VPN Gate server with a user verdict cannot join the automatic pool".to_string());
        }
        let protocol = validate_saved_profile(ip, bytes)?;
        let hash = profile_hash(bytes);
        let profile = AutomaticVpnProfile { id: hash.clone(), ip: ip.to_string(), protocol, hash, score, tested_at, failures: 0 };
        let replaced = self.contains_ip(ip);
        let mut next = self.index.profiles.clone();
        if replaced {
            next.retain(|existing| existing.ip != ip);
        }
        next.push(profile.clone());
        let evicted = sort_and_evict(&mut next, limit, excluded_ips);
        let retained = next.iter().any(|entry| entry.ip == ip && entry.hash == profile.hash);
        let mut removed: Vec<String> = Vec::new();
        if replaced {
            removed.push(ip.to_string());
        }
        for evicted_ip in evicted {
            if evicted_ip != ip && !removed.contains(&evicted_ip) {
                removed.push(evicted_ip);
            }
        }
        if !retained {
            if replaced || !removed.is_empty() {
                self.index.profiles = next;
                self.persist()?;
            }
            return Ok((None, removed));
        }
        if replaced {
            self.index.profiles.retain(|existing| existing.ip != ip);
            // Commit the absence before publishing bytes so an interrupted replacement cannot keep a stale index entry.
            self.persist()?;
        }
        publish_private_file(&self.directory.join(format!("{ip}.ovpn")), bytes)?;
        self.index.profiles = next;
        self.persist()?;
        Ok((Some(profile), removed))
    }

    pub(crate) fn set_limit(
        &mut self,
        limit: usize,
        excluded_ips: &HashSet<String>,
    ) -> Result<Vec<String>, String> {
        let evicted = sort_and_evict(&mut self.index.profiles, limit, excluded_ips);
        if !evicted.is_empty() { self.persist()?; }
        Ok(evicted)
    }

    /// Records a worker tunnel outcome. Returns the IP when repeated failures retired the entry.
    pub(crate) fn record_result(&mut self, id: &str, hash: &str, connected: bool) -> Result<Option<String>, String> {
        let Some(position) = self.index.profiles.iter().position(|profile| profile.id == id && profile.hash == hash) else {
            return Ok(None);
        };
        let profile = &mut self.index.profiles[position];
        if connected {
            if profile.failures == 0 { return Ok(None); }
            profile.failures = 0;
            self.persist()?;
            return Ok(None);
        }
        profile.failures += 1;
        let retired = (profile.failures >= RETIRE_AFTER_FAILURES).then(|| profile.ip.clone());
        if let Some(ip) = &retired { self.index.profiles.retain(|profile| &profile.ip != ip); }
        self.persist()?;
        Ok(retired)
    }

    pub(crate) fn read(&self, id: &str, hash: &str) -> Result<Option<(AutomaticVpnProfile, Vec<u8>)>, String> {
        let Some(profile) = self.index.profiles.iter().find(|profile| profile.id == id && profile.hash == hash) else {
            return Ok(None);
        };
        Ok(Some((profile.clone(), read_matching(&self.directory, profile)?)))
    }

    fn persist(&self) -> Result<(), String> {
        let bytes = serde_json::to_vec(&self.index)
            .map_err(|error| format!("could not encode the automatic VPN server index: {error}"))?;
        if bytes.len() > MAX_INDEX_BYTES {
            return Err("automatic VPN server index exceeds its size limit".to_string());
        }
        publish_private_file(&self.directory.join(INDEX_FILE), &bytes)?;
        self.cleanup_orphans();
        Ok(())
    }

    fn cleanup_orphans(&self) {
        let Ok(entries) = fs::read_dir(&self.directory) else { return };
        let retained: HashSet<String> = self.index.profiles.iter().map(|profile| format!("{}.ovpn", profile.ip)).collect();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name != INDEX_FILE && !retained.contains(&name) &&
                (name.ends_with(".ovpn") || name.ends_with(".part") || name.ends_with(".backup")) {
                if let Err(error) = remove_private_file(&entry.path()) { log::warn!("{error}"); }
            }
        }
    }
}

fn sort_and_evict(
    profiles: &mut Vec<AutomaticVpnProfile>,
    limit: usize,
    excluded_ips: &HashSet<String>,
) -> Vec<String> {
    profiles.sort_by(|left, right| {
        let left_failing = left.failures > 0;
        let right_failing = right.failures > 0;
        let left_excluded = excluded_ips.contains(&left.ip);
        let right_excluded = excluded_ips.contains(&right.ip);
        left_failing
            .cmp(&right_failing)
            .then_with(|| left_excluded.cmp(&right_excluded))
            .then_with(|| left.failures.cmp(&right.failures))
            .then_with(|| right.score.cmp(&left.score))
            .then_with(|| right.tested_at.cmp(&left.tested_at))
    });
    let mut evicted = Vec::new();
    while profiles.len() > limit {
        if let Some(profile) = profiles.pop() {
            evicted.push(profile.ip);
        }
    }
    evicted
}

fn valid_entries(profiles: &[AutomaticVpnProfile]) -> bool {
    let mut ips = HashSet::new();
    profiles.iter().all(|profile| validate_ip(&profile.ip).is_ok() && profile.id == profile.hash &&
        profile.hash.len() == 64 && profile.tested_at >= 0 && ips.insert(profile.ip.as_str()))
}

fn read_matching(directory: &Path, profile: &AutomaticVpnProfile) -> Result<Vec<u8>, String> {
    let bytes = read_private_file(&directory.join(format!("{}.ovpn", profile.ip)), MAX_PROFILE_BYTES)?;
    if profile_hash(&bytes) != profile.hash || validate_saved_profile(&profile.ip, &bytes)? != profile.protocol {
        return Err("automatic VPN server file changed".to_string());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(ip: &str) -> Vec<u8> {
        format!("client\ndev tun\nproto tcp-client\nremote {ip} 443\n<ca>\ncertificate\n</ca>\n{}\nauth-user-pass\n", crate::plugin_vpn::VPN_GATE_PROFILE_MARKER).into_bytes()
    }

    fn pool() -> (tempfile::TempDir, AutomaticProfilePool) {
        let directory = tempfile::tempdir().unwrap();
        let pool = AutomaticProfilePool::open(directory.path().join("automatic-profiles"));
        (directory, pool)
    }

    fn candidate<'a>(ip: &'a str, bytes: &'a [u8], score: u64, tested_at: i64) -> AutomaticProfileCandidate<'a> {
        AutomaticProfileCandidate { ip, bytes, score, tested_at }
    }

    #[test]
    fn stores_tested_servers_and_reopens_them_without_any_verdict() {
        let (directory, mut pool) = pool();
        let bytes = profile("8.8.8.8");
        let (added, removed) = pool.add(candidate("8.8.8.8", &bytes, 10, 1), 5, &HashSet::new(), &HashSet::new()).unwrap();
        let added = added.unwrap();
        assert!(removed.is_empty());
        assert_eq!(added.lease_profile().approval_sequence, 0);
        let reopened = AutomaticProfilePool::open(directory.path().join("automatic-profiles"));
        assert_eq!(reopened.profiles(), vec![added.clone()]);
        assert_eq!(reopened.read(&added.id, &added.hash).unwrap().unwrap().1, bytes);
    }

    #[test]
    fn refuses_marked_ips_and_drops_entries_once_the_user_marks_them() {
        let (_directory, mut pool) = pool();
        let marked = HashSet::from(["1.1.1.1".to_string()]);
        let empty = HashSet::new();
        assert!(pool.add(candidate("1.1.1.1", &profile("1.1.1.1"), 10, 1), 5, &marked, &empty).is_err());
        pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 10, 1), 5, &marked, &empty).unwrap();
        pool.add(candidate("8.8.4.4", &profile("8.8.4.4"), 10, 1), 5, &marked, &empty).unwrap();
        let dropped = pool.reconcile(&HashSet::from(["8.8.8.8".to_string()])).unwrap();
        assert_eq!(dropped, vec!["8.8.8.8".to_string()]);
        assert_eq!(pool.profiles().iter().map(|profile| profile.ip.as_str()).collect::<Vec<_>>(), vec!["8.8.4.4"]);
    }

    #[test]
    fn retires_after_repeated_failures_and_a_success_resets_the_count() {
        let (_directory, mut pool) = pool();
        let empty = HashSet::new();
        let (added, _) = pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 10, 1), 5, &empty, &empty).unwrap();
        let added = added.unwrap();
        assert_eq!(pool.record_result(&added.id, &added.hash, false).unwrap(), None);
        assert_eq!(pool.record_result(&added.id, &added.hash, false).unwrap(), None);
        assert_eq!(pool.record_result(&added.id, &added.hash, true).unwrap(), None);
        for _ in 1..RETIRE_AFTER_FAILURES { assert_eq!(pool.record_result(&added.id, &added.hash, false).unwrap(), None); }
        assert_eq!(pool.record_result(&added.id, &added.hash, false).unwrap(), Some("8.8.8.8".to_string()));
        assert!(pool.profiles().is_empty());
        assert!(pool.read(&added.id, &added.hash).unwrap().is_none());
        assert!(!pool.directory.join("8.8.8.8.ovpn").exists());
    }

    #[test]
    fn keeps_the_best_scored_servers_within_the_retention_capacity() {
        let (_directory, mut pool) = pool();
        let empty = HashSet::new();
        pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 30, 1), 2, &empty, &empty).unwrap();
        pool.add(candidate("8.8.4.4", &profile("8.8.4.4"), 10, 1), 2, &empty, &empty).unwrap();
        let (added, removed) = pool.add(candidate("1.1.1.1", &profile("1.1.1.1"), 20, 1), 2, &empty, &empty).unwrap();
        assert_eq!(added.unwrap().ip, "1.1.1.1");
        assert_eq!(removed, vec!["8.8.4.4".to_string()]);
        assert_eq!(pool.profiles().iter().map(|profile| profile.ip.as_str()).collect::<Vec<_>>(), vec!["8.8.8.8", "1.1.1.1"]);
        assert_eq!(pool.set_limit(1, &empty).unwrap(), vec!["1.1.1.1".to_string()]);
        assert!(!pool.directory.join("1.1.1.1.ovpn").exists());
    }

    #[test]
    fn preserves_newly_passing_lower_score_server_over_failing_or_excluded_high_score_entries() {
        let (_directory, mut pool) = pool();
        let empty = HashSet::new();
        let (high_failing, _) = pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 2_800_000, 1), 2, &empty, &empty).unwrap();
        let high_failing = high_failing.unwrap();
        pool.record_result(&high_failing.id, &high_failing.hash, false).unwrap();
        let (high_excluded, _) = pool.add(candidate("8.8.4.4", &profile("8.8.4.4"), 2_500_000, 1), 2, &empty, &empty).unwrap();
        assert!(high_excluded.is_some());

        let excluded = HashSet::from(["8.8.4.4".to_string()]);
        let (fresh_one, removed_one) = pool.add(candidate("1.1.1.1", &profile("1.1.1.1"), 660_000, 2), 2, &empty, &excluded).unwrap();
        assert_eq!(fresh_one.unwrap().ip, "1.1.1.1");
        assert_eq!(removed_one, vec!["8.8.8.8".to_string()]);
        assert!(!pool.directory.join("8.8.8.8.ovpn").exists());

        let (fresh_two, removed_two) = pool.add(candidate("1.0.0.1", &profile("1.0.0.1"), 500_000, 3), 2, &empty, &excluded).unwrap();
        assert_eq!(fresh_two.unwrap().ip, "1.0.0.1");
        assert_eq!(removed_two, vec!["8.8.4.4".to_string()]);
        assert!(!pool.directory.join("8.8.4.4.ovpn").exists());
        assert_eq!(pool.profiles().iter().map(|profile| profile.ip.as_str()).collect::<Vec<_>>(), vec!["1.1.1.1", "1.0.0.1"]);
    }

    #[test]
    fn evicts_failing_and_excluded_entries_in_strict_health_and_eligibility_order() {
        let (_directory, mut pool) = pool();
        let empty = HashSet::new();
        let (fail_excluded, _) = pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 400, 1), 4, &empty, &empty).unwrap();
        let (fail_open, _) = pool.add(candidate("8.8.4.4", &profile("8.8.4.4"), 300, 1), 4, &empty, &empty).unwrap();
        pool.add(candidate("1.1.1.1", &profile("1.1.1.1"), 200, 1), 4, &empty, &empty).unwrap();
        pool.add(candidate("1.0.0.1", &profile("1.0.0.1"), 100, 1), 4, &empty, &empty).unwrap();
        let fail_excluded = fail_excluded.unwrap();
        let fail_open = fail_open.unwrap();
        pool.record_result(&fail_excluded.id, &fail_excluded.hash, false).unwrap();
        pool.record_result(&fail_open.id, &fail_open.hash, false).unwrap();

        let excluded = HashSet::from(["8.8.8.8".to_string(), "1.1.1.1".to_string()]);
        assert_eq!(pool.set_limit(3, &excluded).unwrap(), vec!["8.8.8.8".to_string()]);
        assert_eq!(pool.set_limit(2, &excluded).unwrap(), vec!["8.8.4.4".to_string()]);
        assert_eq!(pool.set_limit(1, &excluded).unwrap(), vec!["1.1.1.1".to_string()]);
        assert_eq!(pool.profiles().iter().map(|profile| profile.ip.as_str()).collect::<Vec<_>>(), vec!["1.0.0.1"]);
    }

    #[test]
    fn returns_none_without_writing_a_file_when_a_lower_score_candidate_is_not_retained() {
        let (_directory, mut pool) = pool();
        let empty = HashSet::new();
        pool.add(candidate("8.8.8.8", &profile("8.8.8.8"), 300, 1), 2, &empty, &empty).unwrap();
        pool.add(candidate("8.8.4.4", &profile("8.8.4.4"), 200, 1), 2, &empty, &empty).unwrap();

        let (added, removed) = pool.add(candidate("1.1.1.1", &profile("1.1.1.1"), 100, 2), 2, &empty, &empty).unwrap();
        assert!(added.is_none());
        assert!(removed.is_empty());
        assert!(!pool.directory.join("1.1.1.1.ovpn").exists());
        assert_eq!(pool.profiles().iter().map(|profile| profile.ip.as_str()).collect::<Vec<_>>(), vec!["8.8.8.8", "8.8.4.4"]);
    }

    #[test]
    fn an_unreadable_index_starts_empty_instead_of_failing() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("automatic-profiles");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join(INDEX_FILE), b"not json").unwrap();
        assert!(AutomaticProfilePool::open(path).profiles().is_empty());
    }
}
