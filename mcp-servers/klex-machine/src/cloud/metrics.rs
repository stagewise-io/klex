//! Native machine load sampling, independent of MCP principal lifetimes.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

const CAPACITY: usize = 1440;
const RETENTION_MS: i64 = 12 * 60 * 60 * 1000;
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricSample {
    pub timestamp: String,
    pub cpu_percent: f64,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
    pub memory_percent: f64,
    pub disk_used_bytes: u64,
    pub disk_available_bytes: u64,
    pub disk_total_bytes: u64,
    pub disk_percent: f64,
}

pub struct Metrics {
    workspace: PathBuf,
    file: PathBuf,
    samples: Mutex<VecDeque<MetricSample>>,
    stop: watch::Sender<bool>,
    task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

fn prune(samples: &mut VecDeque<MetricSample>, now: i64) {
    samples.retain(|s| {
        crate::time::parse_iso(&s.timestamp).is_some_and(|t| t >= now - RETENTION_MS && t <= now)
    });
    while samples.len() > CAPACITY {
        samples.pop_front();
    }
}

impl Metrics {
    pub fn start(
        data_dir: &Path,
        workspace: &Path,
        logger: crate::logger::Logger,
    ) -> std::io::Result<Arc<Self>> {
        let file = data_dir.join("metrics-history.json");
        let mut samples: VecDeque<MetricSample> = super::edit_ledger::load(&file, &logger)?;
        prune(&mut samples, crate::time::now_ms());
        let (stop, mut stopping) = watch::channel(false);
        let metrics = Arc::new(Self {
            workspace: workspace.into(),
            file,
            samples: Mutex::new(samples),
            stop,
            task: tokio::sync::Mutex::new(None),
        });
        let target = metrics.clone();
        let task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut previous = None;
            let mut count = 0;
            loop {
                tokio::select! {
                    biased;
                    _ = stopping.changed() => break,
                    _ = interval.tick() => {
                        let workspace = target.workspace.clone();
                        let result = tokio::task::spawn_blocking(move || sample(&workspace, previous)).await;
                        match result {
                            Ok(Ok((sample, ticks))) => {
                                previous = Some(ticks);
                                { let mut samples = target.samples.lock().unwrap_or_else(|e| e.into_inner()); samples.push_back(sample); prune(&mut samples, crate::time::now_ms()); }
                                count += 1;
                                if count % 10 == 0 {
                                    let target = target.clone();
                                    if let Err(error) = tokio::task::spawn_blocking(move || target.persist()).await.unwrap_or_else(|e| Err(std::io::Error::other(e))) {
                                        logger.error(json!({"error": error.to_string()}), "Metrics persistence failed");
                                    }
                                }
                            }
                            other => logger.error(json!({"error": format!("{other:?}")}), "Metrics sampling failed"),
                        }
                    }
                }
            }
        });
        *metrics.task.try_lock().expect("new task mutex") = Some(task);
        Ok(metrics)
    }

    fn persist(&self) -> std::io::Result<()> {
        super::edit_ledger::persist(
            &self.file,
            &*self.samples.lock().unwrap_or_else(|e| e.into_inner()),
        )
    }

    pub async fn close(self: &Arc<Self>) -> Result<(), String> {
        self.stop.send_replace(true);
        if let Some(task) = self.task.lock().await.take() {
            task.await.map_err(|e| e.to_string())?;
        }
        let target = self.clone();
        tokio::task::spawn_blocking(move || target.persist())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }

    pub fn snapshot(&self, window: &str, hours: i64) -> Value {
        let samples = self.samples.lock().unwrap_or_else(|e| e.into_inner());
        let cutoff = crate::time::now_ms() - hours * 3600 * 1000;
        let selected: Vec<_> = samples
            .iter()
            .filter(|s| crate::time::parse_iso(&s.timestamp).is_some_and(|t| t >= cutoff))
            .collect();
        json!({"window": window, "sampleIntervalSeconds": 30, "cpuLogicalCores": std::thread::available_parallelism().map_or(1, |n| n.get()), "workspacePath": crate::paths::display(&self.workspace), "current": samples.back(), "samples": selected})
    }
}

fn percent(used: u64, total: u64) -> f64 {
    if total == 0 {
        0.0
    } else {
        (used as f64 / total as f64 * 100.0).clamp(0.0, 100.0)
    }
}
type Ticks = (u64, u64); // total, idle

fn sample(workspace: &Path, previous: Option<Ticks>) -> std::io::Result<(MetricSample, Ticks)> {
    let (ticks, memory_used, memory_total) = crate::platform::inspector::native_load()?;
    let cpu = previous.map_or(0.0, |old| {
        let total = ticks.0.saturating_sub(old.0);
        percent(total.saturating_sub(ticks.1.saturating_sub(old.1)), total)
    });
    let (disk_total, disk_free, disk_available) = crate::platform::inspector::disk(workspace)?;
    let disk_used = disk_total.saturating_sub(disk_free);
    Ok((
        MetricSample {
            timestamp: crate::time::iso_now(),
            cpu_percent: cpu,
            memory_used_bytes: memory_used,
            memory_total_bytes: memory_total,
            memory_percent: percent(memory_used, memory_total),
            disk_used_bytes: disk_used,
            disk_available_bytes: disk_available,
            disk_total_bytes: disk_total,
            disk_percent: percent(disk_used, disk_total),
        },
        ticks,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(timestamp: i64) -> MetricSample {
        MetricSample {
            timestamp: crate::time::iso(timestamp),
            cpu_percent: 20.0,
            memory_used_bytes: 25,
            memory_total_bytes: 100,
            memory_percent: 25.0,
            disk_used_bytes: 50,
            disk_available_bytes: 50,
            disk_total_bytes: 100,
            disk_percent: 50.0,
        }
    }
    #[tokio::test]
    async fn persists_reloads_filters_and_caps_samples() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::time::now_ms();
        let input: VecDeque<_> = [
            now - 13 * 3_600_000,
            now - 7 * 3_600_000,
            now - 2 * 3_600_000,
            now,
        ]
        .into_iter()
        .map(fixture)
        .collect();
        super::super::edit_ledger::persist(&dir.path().join("metrics-history.json"), &input)
            .unwrap();
        let metrics =
            Metrics::start(dir.path(), dir.path(), crate::logger::Logger::silent()).unwrap();
        assert_eq!(
            metrics.snapshot("1h", 1)["samples"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            metrics.snapshot("6h", 6)["samples"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            metrics.snapshot("12h", 12)["samples"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        metrics.close().await.unwrap();
        let saved: VecDeque<MetricSample> = serde_json::from_slice(
            &std::fs::read(dir.path().join("metrics-history.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved.len(), 3);
        let mut many: VecDeque<_> = (0..2000).map(|i| fixture(now - i)).collect();
        prune(&mut many, now);
        assert_eq!(many.len(), CAPACITY);
    }

    #[tokio::test]
    async fn starts_empty_after_moving_an_unreadable_history_aside() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("metrics-history.json"), "[{").unwrap();
        let metrics =
            Metrics::start(dir.path(), dir.path(), crate::logger::Logger::silent()).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("metrics-history.json.corrupt")).unwrap(),
            "[{"
        );
        metrics.close().await.unwrap();
        let saved: VecDeque<MetricSample> = serde_json::from_slice(
            &std::fs::read(dir.path().join("metrics-history.json")).unwrap(),
        )
        .unwrap();
        assert!(saved.len() <= 1);
    }

    #[tokio::test]
    async fn samples_immediately_and_stops_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let metrics =
            Metrics::start(dir.path(), dir.path(), crate::logger::Logger::silent()).unwrap();
        for _ in 0..100 {
            if !metrics.snapshot("1h", 1)["current"].is_null() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let current = metrics.snapshot("1h", 1)["current"].clone();
        assert!(current["memoryTotalBytes"].as_u64().unwrap() > 0);
        assert!(current["diskTotalBytes"].as_u64().unwrap() > 0);
        assert!((0.0..=100.0).contains(&current["cpuPercent"].as_f64().unwrap()));
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(29)).await;
        assert_eq!(
            metrics.snapshot("1h", 1)["samples"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::time::resume();
        for _ in 0..100 {
            if metrics.snapshot("1h", 1)["samples"]
                .as_array()
                .unwrap()
                .len()
                == 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            metrics.snapshot("1h", 1)["samples"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        metrics.close().await.unwrap();
        assert!(metrics.task.lock().await.is_none());
    }
}
