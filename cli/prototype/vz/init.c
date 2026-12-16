// ARM64 PID 1 for a disposable x86-64 agrt root. Only loopback and virtio sockets are available.
#include <fcntl.h>
#include <linux/if.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

/** Fail closed. PID 1 cannot exit without panicking the kernel. */
static void fail(const char *what) {
    perror(what);
    for (;;) pause();
}

/** Attach a boot device at a fixed path in the disposable root. */
static void attach(const char *name, const char *path, const char *type, int flags) {
    mkdir(path, 0755);
    if (mount(name, path, type, flags, NULL)) fail(path);
}

/** Register the translator for little-endian ELF64 x86-64 executables and PIEs. */
static void rosetta(void) {
    attach("rosetta", "/rosetta", "virtiofs", MS_RDONLY);
    attach("binfmt_misc", "/proc/sys/fs/binfmt_misc", "binfmt_misc", 0);
    const char rule[] =
        ":rosetta:M::\\x7fELF\\x02\\x01\\x01\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x00\\x02\\x00\\x3e\\x00"
        ":\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\x00\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xff\\xfe\\xff\\xff\\xff"
        ":/rosetta/rosetta:F";
    int fd = open("/proc/sys/fs/binfmt_misc/register", O_WRONLY);
    if (fd < 0 || write(fd, rule, sizeof(rule)-1) != sizeof(rule)-1) fail("register Rosetta");
    close(fd);
}

/** Mount the session directories, start the guest control process and reap orphans. */
int main(void) {
    attach("devtmpfs", "/dev", "devtmpfs", 0);
    attach("proc", "/proc", "proc", 0);
    attach("sysfs", "/sys", "sysfs", 0);
    attach("tmpfs", "/dev/shm", "tmpfs", 0);
    attach("devpts", "/dev/pts", "devpts", 0);
    attach("bundle", "/mnt/bundle", "virtiofs", MS_RDONLY);
    attach("state", "/mnt/state", "virtiofs", MS_NOSUID | MS_NODEV);
    attach("files", "/mnt/files", "virtiofs", MS_NOSUID | MS_NODEV);
    rosetta();
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    struct ifreq lo = { .ifr_name = "lo", .ifr_flags = IFF_UP };
    if (fd < 0 || ioctl(fd, SIOCSIFFLAGS, &lo)) fail("loopback");
    close(fd);
    setenv("PATH", "/usr/local/bin:/usr/bin:/bin:/app", 1);
    pid_t child = fork();
    if (child < 0) fail("fork");
    if (!child) {
        execl("/usr/local/bin/python3", "python3", "-u", "/guest.py", NULL);
        fail("start x86-64 Python");
    }
    int status;
    while (wait(&status) != child) {}
    fail("guest stopped");
}
