// ARM64 PID 1 for a disposable x86-64 agrt root. The host controls the optional NIC.
#include <fcntl.h>
#include <time.h>
#include <net/if.h>
#include <net/route.h>
#include <arpa/inet.h>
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

/** Set an IPv4 address in an interface or route request. */
static void address(struct sockaddr *dest, const char *text) {
    struct sockaddr_in *ip = (struct sockaddr_in *)dest;
    ip->sin_family = AF_INET;
    if (inet_pton(AF_INET, text, &ip->sin_addr) != 1) fail("IPv4 address");
}

/** Use microsandbox slot zero. Each VM has its own isolated userspace stack. */
static void network(int fd) {
    struct ifreq nic = { .ifr_name = "eth0" };
    address(&nic.ifr_addr, "172.16.0.2");
    if (ioctl(fd, SIOCSIFADDR, &nic)) fail("address");
    address(&nic.ifr_netmask, "255.255.255.252");
    if (ioctl(fd, SIOCSIFNETMASK, &nic)) fail("netmask");
    nic.ifr_flags = IFF_UP;
    if (ioctl(fd, SIOCSIFFLAGS, &nic)) fail("eth0");
    struct rtentry route = { .rt_flags = RTF_UP | RTF_GATEWAY };
    address(&route.rt_dst, "0.0.0.0");
    address(&route.rt_genmask, "0.0.0.0");
    address(&route.rt_gateway, "172.16.0.1");
    if (ioctl(fd, SIOCADDRT, &route)) fail("route");
    FILE *dns = fopen("/etc/resolv.conf", "w");
    if (!dns || fputs("nameserver 172.16.0.1\n", dns) < 0 || fclose(dns)) fail("dns");
}

/** Mount the session directories, start the guest control process and reap orphans. */
int main(void) {
    // Some kernels mount devtmpfs before PID 1. Others start without an RTC.
    struct stat info;
    if (stat("/dev/null", &info) || !S_ISCHR(info.st_mode))
        attach("devtmpfs", "/dev", "devtmpfs", 0);
    const char *epoch = getenv("aex_epoch");
    if (!epoch) fail("missing clock");
    struct timespec now = { .tv_sec = atoll(epoch) };
    if (clock_settime(CLOCK_REALTIME, &now)) fail("clock");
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
    if (getenv("aex_public")) network(fd);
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
