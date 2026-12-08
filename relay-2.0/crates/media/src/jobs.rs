//! 媒体任务状态：running / done / failed，带 ETA 与百分比。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaJob {
    pub id: String,
    pub kind: String,
    pub status: JobStatus,
    pub done: usize,
    pub total: usize,
    pub started_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicJob {
    #[serde(flatten)]
    pub job: MediaJob,
    pub percent: f64,
    pub eta_ms: Option<i64>,
}

#[derive(Default)]
pub struct MediaJobs {
    jobs: BTreeMap<String, MediaJob>,
    seq: u64,
}

impl MediaJobs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn create(&mut self, kind: &str, total: usize) -> MediaJob {
        self.seq += 1;
        let now = now_ms();
        let job = MediaJob {
            id: format!("job_{}", self.seq),
            kind: kind.into(),
            status: JobStatus::Running,
            done: 0,
            total,
            started_at: now,
            updated_at: now,
            detail: None,
        };
        self.jobs.insert(job.id.clone(), job.clone());
        job
    }

    pub fn update(
        &mut self,
        id: &str,
        done: Option<usize>,
        status: Option<JobStatus>,
        detail: Option<String>,
    ) {
        if let Some(job) = self.jobs.get_mut(id) {
            if let Some(done) = done {
                job.done = done.min(job.total);
            }
            if let Some(status) = status {
                job.status = status;
            }
            if detail.is_some() {
                job.detail = detail;
            }
            job.updated_at = now_ms();
        }
    }

    pub fn get(&self, id: &str) -> Option<&MediaJob> {
        self.jobs.get(id)
    }

    pub fn fail_running(&mut self, reason: &str) -> usize {
        let mut count = 0;
        for job in self.jobs.values_mut() {
            if job.status == JobStatus::Running {
                job.status = JobStatus::Failed;
                job.detail = Some(reason.into());
                job.updated_at = now_ms();
                count += 1;
            }
        }
        count
    }

    pub fn public(&self, id: &str) -> Option<PublicJob> {
        let job = self.jobs.get(id)?;
        let percent = if job.total == 0 {
            0.0
        } else {
            (job.done as f64 / job.total as f64) * 100.0
        };
        let eta_ms = if job.status == JobStatus::Running && job.done > 0 {
            let elapsed = job.updated_at - job.started_at;
            let per = elapsed as f64 / job.done as f64;
            Some((per * (job.total - job.done) as f64).round() as i64)
        } else {
            None
        };
        Some(PublicJob {
            job: job.clone(),
            percent: (percent * 10.0).round() / 10.0,
            eta_ms,
        })
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
