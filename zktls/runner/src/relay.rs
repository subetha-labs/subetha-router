//! Proxy-TLS mode (verifier process): byte-limited wrapper around the socket to the Provider.
//!
//! Upstream `Verifier::run(server_socket)` relays TLS records between the prover (over the mux) and the server with
//! no limit of its own; the limits the Router passes (`--max-relay-sent`, `--max-relay-recv`, per direction) are
//! enforced here. Only counters are kept: no relayed byte is copied, logged or kept beyond the write/read call.
//! The first byte over a limit fails that call with an `io::Error` and sets a shared trip flag, so the caller can
//! classify the failed session as `proxy_limit` without parsing error strings.

use std::{
    io,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, ready},
};

use futures::{AsyncRead, AsyncWrite};

/// Shared flag set when a relay limit trips (cloned out of [`LimitedIo::new`]).
#[derive(Clone, Debug, Default)]
pub struct LimitTrip(Arc<AtomicBool>);

impl LimitTrip {
    pub fn tripped(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    fn trip(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Relay socket with per-direction byte limits: writes = prover -> Provider (`max_sent`), reads = Provider -> prover
/// (`max_recv`). A write is cut to the remaining room; the first byte beyond it is refused.
pub struct LimitedIo<T> {
    inner: T,
    sent: usize,
    recv: usize,
    max_sent: usize,
    max_recv: usize,
    trip: LimitTrip,
}

impl<T> LimitedIo<T> {
    pub fn new(inner: T, max_sent: usize, max_recv: usize) -> (Self, LimitTrip) {
        let trip = LimitTrip::default();
        (Self { inner, sent: 0, recv: 0, max_sent, max_recv, trip: trip.clone() }, trip)
    }

    /// (bytes relayed prover -> Provider, bytes relayed Provider -> prover) so far (test observation only).
    #[cfg(test)]
    pub fn counts(&self) -> (usize, usize) {
        (self.sent, self.recv)
    }
}

fn limit_error(direction: &'static str) -> io::Error {
    io::Error::other(format!("proxy relay limit reached ({direction})"))
}

impl<T: AsyncRead + Unpin> AsyncRead for LimitedIo<T> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if this.trip.tripped() {
            return Poll::Ready(Err(limit_error("relay")));
        }
        if buf.is_empty() {
            return Poll::Ready(Ok(0)); // never probe (or consume) on an empty read
        }
        let room = this.max_recv.saturating_sub(this.recv);
        if room == 0 {
            // Exactly at the limit: a clean EOF is still an EOF. Probe one byte; an extra byte (never forwarded)
            // is the first byte over the limit.
            let mut probe = [0u8; 1];
            let n = ready!(Pin::new(&mut this.inner).poll_read(cx, &mut probe))?;
            if n == 0 {
                return Poll::Ready(Ok(0));
            }
            this.trip.trip();
            return Poll::Ready(Err(limit_error("recv")));
        }
        // Never read past the room, so the bytes beyond the limit are not pulled off the socket.
        let want = buf.len().min(room);
        let n = ready!(Pin::new(&mut this.inner).poll_read(cx, &mut buf[..want]))?;
        this.recv += n;
        Poll::Ready(Ok(n))
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for LimitedIo<T> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if this.trip.tripped() {
            return Poll::Ready(Err(limit_error("relay")));
        }
        if buf.is_empty() {
            return Pin::new(&mut this.inner).poll_write(cx, buf);
        }
        let room = this.max_sent.saturating_sub(this.sent);
        if room == 0 {
            this.trip.trip();
            return Poll::Ready(Err(limit_error("sent")));
        }
        let want = buf.len().min(room);
        let n = ready!(Pin::new(&mut this.inner).poll_write(cx, &buf[..want]))?;
        this.sent += n;
        Poll::Ready(Ok(n))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_close(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::{AsyncReadExt, AsyncWriteExt, io::Cursor};

    #[tokio::test]
    async fn reads_exactly_up_to_the_limit_then_trips() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(vec![7u8; 10]), 100, 4);
        let mut buf = [0u8; 8];
        assert_eq!(io.read(&mut buf).await.unwrap(), 4);
        assert!(!trip.tripped());
        let err = io.read(&mut buf).await.unwrap_err();
        assert!(err.to_string().contains("recv"), "{err}");
        assert!(trip.tripped());
        assert_eq!(io.counts(), (0, 4));
    }

    #[tokio::test]
    async fn writes_exactly_up_to_the_limit_then_trips_and_flush_close_pass_through() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(Vec::new()), 3, 100);
        assert_eq!(io.write(b"ab").await.unwrap(), 2);
        assert_eq!(io.write(b"cd").await.unwrap(), 1); // cut to the room
        assert!(!trip.tripped());
        let err = io.write(b"e").await.unwrap_err();
        assert!(err.to_string().contains("sent"), "{err}");
        assert!(trip.tripped());
        io.flush().await.unwrap();
        io.close().await.unwrap();
        assert_eq!(io.counts(), (3, 0));
        assert_eq!(io.inner.into_inner(), b"abc");
    }

    #[tokio::test]
    async fn exact_limit_then_eof_is_a_clean_eof_and_one_extra_byte_trips() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(vec![1u8; 4]), 100, 4);
        let mut buf = [0u8; 8];
        assert_eq!(io.read(&mut buf).await.unwrap(), 4);
        assert_eq!(io.read(&mut buf).await.unwrap(), 0, "EOF exactly at the limit is an EOF");
        assert!(!trip.tripped());
        let (mut io, trip) = LimitedIo::new(Cursor::new(vec![1u8; 5]), 100, 4);
        assert_eq!(io.read(&mut buf).await.unwrap(), 4);
        assert!(io.read(&mut buf).await.is_err());
        assert!(trip.tripped());
        // sticky: every later call fails in either direction
        assert!(io.read(&mut buf).await.is_err());
        assert!(io.write(b"x").await.is_err());
        assert_eq!(io.counts(), (0, 4));
    }

    #[tokio::test]
    async fn empty_read_at_the_limit_neither_consumes_nor_trips() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(vec![1u8; 5]), 100, 4);
        let mut buf = [0u8; 8];
        assert_eq!(io.read(&mut buf).await.unwrap(), 4);
        assert_eq!(io.read(&mut []).await.unwrap(), 0);
        assert!(!trip.tripped());
        assert_eq!(io.inner.position(), 4, "the extra byte was not consumed");
        assert!(io.read(&mut buf).await.is_err());
        assert!(trip.tripped());
    }

    #[tokio::test]
    async fn oversized_write_is_sliced_and_only_the_transferred_bytes_count() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(Vec::new()), 5, 100);
        assert_eq!(io.write(&[9u8; 64]).await.unwrap(), 5);
        assert_eq!(io.counts(), (5, 0));
        assert!(!trip.tripped());
        assert_eq!(io.write(&[]).await.unwrap(), 0, "zero-length write passes through");
        assert!(io.write(b"z").await.is_err());
        assert!(trip.tripped());
        assert_eq!(io.inner.into_inner().len(), 5, "nothing beyond the limit reached the socket");
    }

    #[tokio::test]
    async fn below_the_limits_is_transparent() {
        let (mut io, trip) = LimitedIo::new(Cursor::new(b"hello".to_vec()), 16, 16);
        let mut out = Vec::new();
        io.read_to_end(&mut out).await.unwrap();
        assert_eq!(out, b"hello");
        assert!(!trip.tripped());
        assert_eq!(io.counts(), (0, 5));
    }
}
