/// 摸鱼工作区内置 2048 小游戏（移植自 packages/shared/src/game2048.ts）
#[derive(Debug, Clone)]
pub struct Game2048 {
    pub board: [[u32; 4]; 4],
    pub score: u32,
    pub best_score: u32,
    pub over: bool,
    rng_state: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
}

impl Default for Game2048 {
    fn default() -> Self {
        Self::new(0x5EED_2048_CAFE_BABEu64)
    }
}

impl Game2048 {
    pub fn new(seed: u64) -> Self {
        let mut game = Self {
            board: [[0; 4]; 4],
            score: 0,
            best_score: 0,
            over: false,
            rng_state: if seed == 0 { 1 } else { seed },
        };
        game.spawn_tile();
        game.spawn_tile();
        game
    }

    pub fn reset(&mut self) {
        let best = self.best_score;
        let next_seed = self.next_rand() ^ 0x9E37_79B9_7F4A_7C15;
        *self = Self::new(next_seed);
        self.best_score = best;
    }

    fn next_rand(&mut self) -> u64 {
        let mut x = self.rng_state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.rng_state = x;
        x
    }

    fn spawn_tile(&mut self) -> bool {
        let mut empty = Vec::new();
        for r in 0..4 {
            for c in 0..4 {
                if self.board[r][c] == 0 {
                    empty.push((r, c));
                }
            }
        }
        if empty.is_empty() {
            return false;
        }
        let idx = (self.next_rand() as usize) % empty.len();
        let (r, c) = empty[idx];
        let val = if (self.next_rand() % 10) == 0 { 4 } else { 2 };
        self.board[r][c] = val;
        true
    }

    fn slide_line(line: [u32; 4]) -> ([u32; 4], u32, bool) {
        let mut compact = [0u32; 4];
        let mut idx = 0;
        for &v in &line {
            if v != 0 {
                compact[idx] = v;
                idx += 1;
            }
        }
        let mut merged = [0u32; 4];
        let mut out = 0;
        let mut gained = 0;
        let mut i = 0;
        while i < 4 {
            if compact[i] == 0 {
                break;
            }
            if i + 1 < 4 && compact[i] == compact[i + 1] {
                let sum = compact[i] * 2;
                merged[out] = sum;
                gained += sum;
                out += 1;
                i += 2;
            } else {
                merged[out] = compact[i];
                out += 1;
                i += 1;
            }
        }
        let changed = merged != line;
        (merged, gained, changed)
    }

    pub fn step(&mut self, dir: Direction) -> bool {
        if self.over {
            return false;
        }
        let mut moved = false;
        let mut gained_total = 0;

        for i in 0..4 {
            let line = match dir {
                Direction::Left => self.board[i],
                Direction::Right => [
                    self.board[i][3],
                    self.board[i][2],
                    self.board[i][1],
                    self.board[i][0],
                ],
                Direction::Up => [
                    self.board[0][i],
                    self.board[1][i],
                    self.board[2][i],
                    self.board[3][i],
                ],
                Direction::Down => [
                    self.board[3][i],
                    self.board[2][i],
                    self.board[1][i],
                    self.board[0][i],
                ],
            };
            let (next, gained, changed) = Self::slide_line(line);
            if changed {
                moved = true;
                gained_total += gained;
                match dir {
                    Direction::Left => self.board[i] = next,
                    Direction::Right => {
                        self.board[i] = [next[3], next[2], next[1], next[0]];
                    }
                    Direction::Up => {
                        for r in 0..4 {
                            self.board[r][i] = next[r];
                        }
                    }
                    Direction::Down => {
                        for r in 0..4 {
                            self.board[3 - r][i] = next[r];
                        }
                    }
                }
            }
        }

        if moved {
            self.score += gained_total;
            if self.score > self.best_score {
                self.best_score = self.score;
            }
            self.spawn_tile();
            self.over = !self.has_moves();
        }
        moved
    }

    pub fn has_moves(&self) -> bool {
        for r in 0..4 {
            for c in 0..4 {
                let v = self.board[r][c];
                if v == 0 {
                    return true;
                }
                if r + 1 < 4 && self.board[r + 1][c] == v {
                    return true;
                }
                if c + 1 < 4 && self.board[r][c + 1] == v {
                    return true;
                }
            }
        }
        false
    }
}
