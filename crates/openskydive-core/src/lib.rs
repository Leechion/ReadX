//! Verbatim Rust core modules from `ThinkFlowLab/openSkydive` v0.3.1 (Apache-2.0):
//! - `backend`: Python bridge process lifecycle (`Invocation`, `ProcessBackend`, `AgentBackend`, `pump`, `kill_tree`)
//! - `tracker`: Live task state tracking & crash/cancellation reporting (`TaskTracker`)
//! - `esc_esc`: Double-Esc within 1 second emergency stop detector (`EscEsc`)

pub mod backend;
pub mod esc_esc;
pub mod remote;
pub mod tracker;
