use crate::protocol::OutputStream;
use std::collections::VecDeque;

/// One sequence-numbered chunk of process output stored strictly in memory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chunk {
    pub seq: u64,
    pub stream: OutputStream,
    pub data: Vec<u8>,
}

/// Snapshot returned by [`RingBuffer::replay_after`].
#[derive(Debug, Clone)]
pub struct ReplaySnapshot {
    pub chunks: Vec<Chunk>,
    pub from_seq: u64,
    pub to_seq: u64,
    pub first_retained_seq: u64,
    pub truncated: bool,
    pub dropped_chunks: u64,
    pub dropped_bytes: u64,
}

/// Bounded, sequence-numbered in-memory ring buffer for child stdout/stderr.
///
/// Matches the eviction and truncation semantics of PocketAgent's
/// `OutputBuffer` (`apps/server/src/terminal/output-buffer.ts`):
/// - Every appended chunk gets a strictly increasing `seq` starting at 1.
/// - Oldest chunks are evicted once total buffered bytes exceed `max_bytes`,
///   always retaining at least the newest chunk so the latest output is never
///   silently dropped.
/// - `replay_after(after_seq)` marks `truncated = true` whenever the client's
///   next expected chunk (`after_seq + 1`) was already evicted.
/// - Never written to disk.
#[derive(Debug)]
pub struct RingBuffer {
    max_bytes: usize,
    chunks: VecDeque<Chunk>,
    total_bytes: usize,
    last_seq: u64,
    dropped_chunks: u64,
    dropped_bytes: u64,
}

impl RingBuffer {
    pub fn new(max_bytes: usize) -> Self {
        assert!(max_bytes > 0, "max_bytes must be positive");
        Self {
            max_bytes,
            chunks: VecDeque::new(),
            total_bytes: 0,
            last_seq: 0,
            dropped_chunks: 0,
            dropped_bytes: 0,
        }
    }

    pub fn append(&mut self, stream: OutputStream, data: Vec<u8>) -> u64 {
        self.last_seq += 1;
        let seq = self.last_seq;
        let len = data.len();
        self.chunks.push_back(Chunk { seq, stream, data });
        self.total_bytes += len;
        self.evict();
        seq
    }

    fn evict(&mut self) {
        while self.total_bytes > self.max_bytes && self.chunks.len() > 1 {
            if let Some(dropped) = self.chunks.pop_front() {
                let n = dropped.data.len();
                self.total_bytes = self.total_bytes.saturating_sub(n);
                self.dropped_chunks += 1;
                self.dropped_bytes += n as u64;
            }
        }
    }

    pub fn last_seq(&self) -> u64 {
        self.last_seq
    }

    pub fn first_retained_seq(&self) -> u64 {
        self.chunks
            .front()
            .map(|c| c.seq)
            .unwrap_or(self.last_seq + 1)
    }

    pub fn byte_len(&self) -> usize {
        self.total_bytes
    }

    pub fn dropped_chunks(&self) -> u64 {
        self.dropped_chunks
    }

    pub fn dropped_bytes(&self) -> u64 {
        self.dropped_bytes
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn chunks_iter(&self) -> impl Iterator<Item = &Chunk> {
        self.chunks.iter()
    }

    /// Reconstructs a `RingBuffer` from serialized handoff state during an
    /// in-place `execve` upgrade, preserving exact sequence numbers and
    /// eviction/truncation counters.
    pub fn from_parts(
        max_bytes: usize,
        chunks: Vec<Chunk>,
        last_seq: u64,
        dropped_chunks: u64,
        dropped_bytes: u64,
    ) -> Self {
        let mut total_bytes = 0usize;
        let mut deque = VecDeque::with_capacity(chunks.len());
        for c in chunks {
            total_bytes = total_bytes.saturating_add(c.data.len());
            deque.push_back(c);
        }
        let mut buf = Self {
            max_bytes: max_bytes.max(1),
            chunks: deque,
            total_bytes,
            last_seq,
            dropped_chunks,
            dropped_bytes,
        };
        buf.evict();
        buf
    }

    pub fn replay_after(&self, after_seq: u64) -> ReplaySnapshot {
        let first_retained = self.first_retained_seq();
        let truncated = !self.chunks.is_empty() && after_seq.saturating_add(1) < first_retained;

        if after_seq >= self.last_seq {
            return ReplaySnapshot {
                chunks: Vec::new(),
                from_seq: self.last_seq,
                to_seq: self.last_seq,
                first_retained_seq: first_retained,
                truncated: false,
                dropped_chunks: self.dropped_chunks,
                dropped_bytes: self.dropped_bytes,
            };
        }

        let selected: Vec<Chunk> = self
            .chunks
            .iter()
            .filter(|c| c.seq > after_seq)
            .cloned()
            .collect();

        if selected.is_empty() {
            return ReplaySnapshot {
                chunks: Vec::new(),
                from_seq: self.last_seq,
                to_seq: self.last_seq,
                first_retained_seq: first_retained,
                truncated,
                dropped_chunks: self.dropped_chunks,
                dropped_bytes: self.dropped_bytes,
            };
        }

        let from_seq = selected[0].seq - 1;
        let to_seq = selected[selected.len() - 1].seq;

        ReplaySnapshot {
            chunks: selected,
            from_seq,
            to_seq,
            first_retained_seq: first_retained,
            truncated,
            dropped_chunks: self.dropped_chunks,
            dropped_bytes: self.dropped_bytes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_from_seq_returns_strictly_newer_chunks() {
        let mut buf = RingBuffer::new(1024);
        assert_eq!(buf.append(OutputStream::Stdout, b"one\n".to_vec()), 1);
        assert_eq!(buf.append(OutputStream::Stderr, b"two\n".to_vec()), 2);
        assert_eq!(buf.append(OutputStream::Stdout, b"three\n".to_vec()), 3);

        let all = buf.replay_after(0);
        assert!(!all.truncated);
        assert_eq!(all.from_seq, 0);
        assert_eq!(all.to_seq, 3);
        assert_eq!(all.first_retained_seq, 1);
        assert_eq!(all.chunks.len(), 3);

        let tail = buf.replay_after(1);
        assert!(!tail.truncated);
        assert_eq!(tail.from_seq, 1);
        assert_eq!(tail.to_seq, 3);
        assert_eq!(tail.chunks.len(), 2);
        assert_eq!(tail.chunks[0].seq, 2);
        assert_eq!(tail.chunks[0].stream, OutputStream::Stderr);
        assert_eq!(tail.chunks[1].seq, 3);

        let none = buf.replay_after(3);
        assert!(!none.truncated);
        assert!(none.chunks.is_empty());
        assert_eq!(none.to_seq, 3);
    }

    #[test]
    fn eviction_drops_oldest_and_reports_truncation() {
        let mut buf = RingBuffer::new(10);
        buf.append(OutputStream::Stdout, b"12345".to_vec()); // seq 1, 5 bytes
        buf.append(OutputStream::Stdout, b"67890".to_vec()); // seq 2, 10 bytes
        assert_eq!(buf.dropped_chunks(), 0);
        assert_eq!(buf.first_retained_seq(), 1);

        buf.append(OutputStream::Stdout, b"abcde".to_vec()); // seq 3 -> evicts seq 1
        assert_eq!(buf.dropped_chunks(), 1);
        assert_eq!(buf.dropped_bytes(), 5);
        assert_eq!(buf.first_retained_seq(), 2);
        assert_eq!(buf.byte_len(), 10);

        // Client requesting after seq 0 missed seq 1 -> truncated
        let snap0 = buf.replay_after(0);
        assert!(snap0.truncated);
        assert_eq!(snap0.first_retained_seq, 2);
        assert_eq!(snap0.from_seq, 1);
        assert_eq!(snap0.to_seq, 3);
        assert_eq!(snap0.dropped_chunks, 1);
        assert_eq!(snap0.dropped_bytes, 5);
        assert_eq!(snap0.chunks.len(), 2);

        // Client requesting after seq 1 gets seq 2..=3 seamlessly -> not truncated
        let snap1 = buf.replay_after(1);
        assert!(!snap1.truncated);
        assert_eq!(snap1.chunks.len(), 2);
        assert_eq!(snap1.chunks[0].seq, 2);
    }

    #[test]
    fn single_oversized_chunk_is_retained() {
        let mut buf = RingBuffer::new(4);
        buf.append(OutputStream::Stdout, b"ab".to_vec()); // seq 1
        buf.append(OutputStream::Stdout, b"0123456789".to_vec()); // seq 2 (10 > 4)
        assert_eq!(buf.dropped_chunks(), 1);
        assert_eq!(buf.first_retained_seq(), 2);
        let snap = buf.replay_after(0);
        assert!(snap.truncated);
        assert_eq!(snap.chunks.len(), 1);
        assert_eq!(snap.chunks[0].data, b"0123456789");
    }
}
