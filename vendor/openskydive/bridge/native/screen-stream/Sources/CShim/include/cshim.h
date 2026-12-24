#include <sys/mman.h>
#include <fcntl.h>
#include <spawn.h>
// shm_open is variadic in C, which Swift cannot call directly.
static inline int osd_shm_open(const char *name, int oflag, mode_t mode) { return shm_open(name, oflag, mode); }
// A full memory fence, for the frame slots' sequence lock.
static inline void osd_fence(void) { __atomic_thread_fence(__ATOMIC_SEQ_CST); }
// Private libsystem call: a child spawned with this attribute becomes its own "responsible
// process", so macOS privacy (TCC) checks are made against the child's own code signature
// instead of the app that started the parent (Terminal, an IDE, the bridge's Python, ...).
int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);
