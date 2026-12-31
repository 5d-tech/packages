// One Apple Virtualization VM per run. Only public runs have a NIC.
import CryptoKit
import Foundation
import Virtualization

/// Connect to a private datagram socket owned by the microsandbox network engine.
@_silgen_name("aex_network") func startNetwork() -> Int32

/// Keep results in disk order even when the read workers finish out of order.
final class Blocks: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [SHA256.Digest?]
    /// Reserve one result for each allocated block.
    init(_ count: Int) { values = Array(repeating: nil, count: count) }
    /// Publish one completed block.
    func put(_ index: Int, _ digest: SHA256.Digest) {
        lock.lock()
        defer { lock.unlock() }
        values[index] = digest
    }
    /// Called after all workers have finished. A short read invalidates the disk.
    func combine(into hash: inout SHA256) throws {
        for value in values {
            guard let value else { throw Failure("Cannot hash disk") }
            hash.update(data: Data(value))
        }
    }
}

/// Hash the logical length and each allocated range, including its position.
/// APFS clones preserve sparse ranges. Never read gigabytes of empty space.
func diskDigest(_ path: String) throws -> String {
    let fd = open(path, O_RDONLY | O_NOFOLLOW)
    guard fd >= 0 else { throw Failure("Cannot read the prepared disk") }
    defer { close(fd) }
    let size = lseek(fd, 0, SEEK_END)
    guard size == 6 * 1024 * 1024 * 1024 else { throw Failure("Unexpected disk size") }
    var hash = SHA256()
    withUnsafeBytes(of: size.bigEndian) { hash.update(bufferPointer: $0) }
    var offset: off_t = 0
    let blockSize = 4 * 1024 * 1024
    var ranges = [(off_t, Int)]()
    while offset < size {
        let start = lseek(fd, offset, SEEK_DATA)
        if start == -1 && errno == ENXIO { break }
        guard start >= offset else { throw Failure("Cannot locate disk data") }
        let end = lseek(fd, start, SEEK_HOLE)
        guard end > start && end <= size else { throw Failure("Cannot locate disk hole") }
        withUnsafeBytes(of: start.bigEndian) { hash.update(bufferPointer: $0) }
        withUnsafeBytes(of: end.bigEndian) { hash.update(bufferPointer: $0) }
        offset = start
        while offset < end {
            let count = min(blockSize, Int(end - offset))
            ranges.append((offset, count))
            offset += off_t(count)
        }
    }
    let jobs = ranges
    let blocks = Blocks(jobs.count)
    let workers = min(4, jobs.count)
    DispatchQueue.concurrentPerform(iterations: workers) { worker in
        let buffer = UnsafeMutableRawPointer.allocate(byteCount: blockSize, alignment: 4096)
        defer { buffer.deallocate() }
        for index in stride(from: worker, to: jobs.count, by: workers) {
            let (position, count) = jobs[index]
            guard pread(fd, buffer, count, position) == count else { return }
            var block = SHA256()
            block.update(bufferPointer: UnsafeRawBufferPointer(start: buffer, count: count))
            blocks.put(index, block.finalize())
        }
    }
    try blocks.combine(into: &hash)
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
}

/// Keep clones beside the seed on the same volume. Only reclaim names owned
/// by a dead helper. Never follow a directory or remove a live helper's disk.
func privateDisk(_ seed: String, digest: String) throws -> String {
    let dir = URL(fileURLWithPath: seed).deletingLastPathComponent().appendingPathComponent(".aex-runs")
    if mkdir(dir.path, 0o700) != 0 && errno != EEXIST {
        throw Failure("Cannot create private VM disk directory")
    }
    var info = stat()
    guard lstat(dir.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR,
          info.st_uid == getuid(), info.st_mode & 0o077 == 0 else {
        throw Failure("Unsafe VM disk directory")
    }
    let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
    for name in files where name.hasPrefix("run-") && name.hasSuffix(".ext4") {
        guard let pid = pid_t(name.dropFirst(4).dropLast(5)), pid > 0,
              name == "run-\(pid).ext4" else { continue }
        if pid == getpid() || (kill(pid, 0) == -1 && errno == ESRCH) {
            unlink(dir.appendingPathComponent(name).path)
        }
    }
    let path = dir.appendingPathComponent("run-\(getpid()).ext4").path
    guard clonefile(seed, path, UInt32(CLONE_NOFOLLOW)) == 0 else {
        throw Failure("Cannot clone the disk. Prepare the image on APFS.")
    }
    do {
        guard try diskDigest(path) == digest else {
            throw Failure("Prepared disk digest mismatch. Run aex apple-vm install again.")
        }
        return path
    } catch {
        unlink(path)
        throw error
    }
}

/// Construct the Linux machine from a private disk clone and explicit directory shares.
func machine(_ args: [String], disk: String) throws -> VZVirtualMachine {
    guard VZVirtualMachine.isSupported, VZLinuxRosettaDirectoryShare.availability == .installed else {
        throw Failure("Apple virtualization and Linux Intel translation must be available")
    }
    let config = VZVirtualMachineConfiguration()
    config.cpuCount = Int(args[3]) ?? 0
    config.memorySize = (UInt64(args[4]) ?? 0) * 1024 * 1024
    let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: args[1]))
    loader.commandLine = "console=hvc0 root=/dev/vda rootfstype=ext4 rw rootwait init=/init quiet panic=1 aex_epoch=\(Int(Date().timeIntervalSince1970))"
    config.bootLoader = loader
    config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment:
        try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: disk), readOnly: false))]
    let console = VZVirtioConsoleDeviceSerialPortConfiguration()
    console.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil,
                                                           fileHandleForWriting: .standardError)
    config.serialPorts = [console]
    config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    if args[9] == "public" {
        let fd = startNetwork()
        guard fd >= 0 else { throw Failure("Cannot attach filtered network") }
        let nic = VZVirtioNetworkDeviceConfiguration()
        nic.macAddress = VZMACAddress(string: "02:6d:73:00:00:02")!
        nic.attachment = VZFileHandleNetworkDeviceAttachment(
            fileHandle: FileHandle(fileDescriptor: fd, closeOnDealloc: true))
        config.networkDevices = [nic]
        loader.commandLine += " aex_public=1"
    }
    config.socketDevices = [VZVirtioSocketDeviceConfiguration()]
    let translator = VZVirtioFileSystemDeviceConfiguration(tag: "rosetta")
    translator.share = try VZLinuxRosettaDirectoryShare()
    var shares = [translator]
    for (i, tag) in ["bundle", "state", "files"].enumerated() {
        let device = VZVirtioFileSystemDeviceConfiguration(tag: tag)
        let dir = VZSharedDirectory(url: URL(fileURLWithPath: args[5+i]), readOnly: tag == "bundle")
        device.share = VZSingleDirectoryShare(directory: dir)
        shares.append(device)
    }
    for (index, path) in args.dropFirst(10).enumerated() {
        let url = URL(fileURLWithPath: path, isDirectory: true)
        guard let resolved = realpath(path, nil) else { throw Failure("Missing project directory") }
        defer { free(resolved) }
        guard String(cString: resolved) == path,
              try url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true else {
            throw Failure("Project share must be a resolved directory")
        }
        let device = VZVirtioFileSystemDeviceConfiguration(tag: "project\(index)")
        device.share = VZSingleDirectoryShare(directory: VZSharedDirectory(url: url, readOnly: false))
        shares.append(device)
    }
    config.directorySharingDevices = shares
    try config.validate()
    return VZVirtualMachine(configuration: config)
}

/// Report startup failures on stderr for aex.
struct Failure: Error, CustomStringConvertible {
    let description: String
    /// Store the failed startup condition.
    init(_ reason: String) { description = reason }
}

/// Open a Unix socket relative to the helper's per-run, owner-only working directory.
func endpoint(_ name: String, listening: Bool) throws -> Int32 {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let size = socklen_t(address.sun_len)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: name.utf8) }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            listening ? bind(fd, $0, size) : connect(fd, $0, size)
        }
    }
    guard result == 0, !listening || listen(fd, 32) == 0 else {
        close(fd)
        throw Failure("Could not open \(name)")
    }
    return fd
}

/// Copy a stream with backpressure. Only the forwarding workers may block.
func copyStream(_ src: Int32, _ dst: Int32) {
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    defer { shutdown(dst, SHUT_WR) }
    while true {
        let count = read(src, &buffer, buffer.count)
        if count <= 0 { return }
        var written = 0
        while written < count {
            let n = buffer.withUnsafeBytes { write(dst, $0.baseAddress! + written, count - written) }
            if n <= 0 { return }
            written += n
        }
    }
}

/// Hold the VZ connection until both sides have finished.
func relay(_ fd: Int32, _ connection: VZVirtioSocketConnection, _ slots: DispatchSemaphore,
           model: Bool = false) {
    let guest = connection.fileDescriptor
    _ = fcntl(guest, F_SETFL, fcntl(guest, F_GETFL) & ~O_NONBLOCK)
    // A peer that stops reading must not hold a worker in write indefinitely.
    var timeout = timeval(tv_sec: 30, tv_usec: 0)
    for socket in [guest, fd] {
        _ = setsockopt(socket, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    }
    let group = DispatchGroup()
    let workers = DispatchQueue.global(qos: .userInitiated)
    workers.async(group: group) {
        copyStream(fd, guest)
        // Model requests use one exchange per socket. Wake the reverse worker
        // even when the guest ignores the broker closing a timed-out request.
        if model {
            shutdown(fd, SHUT_RDWR)
            shutdown(guest, SHUT_RDWR)
        }
    }
    workers.async(group: group) { copyStream(guest, fd) }
    group.notify(queue: .main) {
        close(fd)
        connection.close()
        slots.signal()
    }
}

/// Only guest-initiated traffic to this port can reach the host's model broker.
final class Broker: NSObject, VZVirtioSocketListenerDelegate {
    private let slots = DispatchSemaphore(value: 8)
    /// Only the broker socket accepts a guest dial.
    func listener(_ listener: VZVirtioSocketListener, shouldAcceptNewConnection connection: VZVirtioSocketConnection,
                  from socketDevice: VZVirtioSocketDevice) -> Bool {
        guard slots.wait(timeout: .now()) == .success else { return false }
        guard let fd = try? endpoint("model", listening: false) else {
            slots.signal()
            return false
        }
        relay(fd, connection, slots, model: true)
        return true
    }
}

/// Accept local connections in the private directory and dial one fixed guest port.
func expose(_ name: String, _ port: UInt32, _ device: VZVirtioSocketDevice) throws -> DispatchSourceRead {
    // Reserve separate capacity for control even when Portal is busy.
    let slots = DispatchSemaphore(value: name == "portal" ? 12 : 2)
    let socket = try endpoint(name, listening: true)
    let source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: .main)
    source.setEventHandler {
        let fd = accept(socket, nil, nil)
        if fd < 0 { return }
        guard slots.wait(timeout: .now()) == .success else { close(fd); return }
        device.connect(toPort: port) { result in
            switch result {
            case .success(let connection): relay(fd, connection, slots)
            case .failure:
                close(fd)
                slots.signal()
            }
        }
    }
    source.resume()
    return source
}

/// Terminate the helper on a guest stop, a boot error, or loss of the aex parent.
final class Lifecycle: NSObject, VZVirtualMachineDelegate {
    var endpoints = [DispatchSourceRead]()
    let broker = Broker()
    let listener = VZVirtioSocketListener()
    /// Leave when the guest powers off.
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { exit(0) }
    /// Pass a VM failure to the launching process.
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fatal(error)
    }
    /// Publish control and Portal, and attach the credential broker.
    func start(_ vm: VZVirtualMachine) throws {
        guard let device = vm.socketDevices.first as? VZVirtioSocketDevice else {
            throw Failure("No virtio socket device")
        }
        listener.delegate = broker
        device.setSocketListener(listener, forPort: 3003)
        endpoints = try [expose("control", 3001, device), expose("portal", 3002, device)]
    }
}

/// A boot failure must never select a less restrictive backend.
func fatal(_ error: Error) -> Never {
    FileHandle.standardError.write(Data("Apple VM failed: \(error)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
if args.count == 3 && args[1] == "--disk-digest" {
    do { print(try diskDigest(args[2])) } catch { fatal(error) }
    exit(0)
}
if args.count == 2 && args[1] == "--project-shares" { exit(0) }
guard args.count >= 10, ["none", "public"].contains(args[9]) else { exit(2) }
signal(SIGPIPE, SIG_IGN)
let lifecycle = Lifecycle()
let vm: VZVirtualMachine
let disk: String
do { disk = try privateDisk(args[2], digest: args[8]) } catch { fatal(error) }
atexit { unlink(disk) }
do { vm = try machine(args, disk: disk) } catch { fatal(error) }
vm.delegate = lifecycle
FileHandle.standardInput.readabilityHandler = { handle in
    if handle.availableData.isEmpty { exit(0) }
}
vm.start { result in
    do {
        try result.get()
        // VZ now owns the open file. The kernel reclaims it even on SIGKILL.
        guard unlink(disk) == 0 else { throw Failure("Cannot detach disposable disk") }
        try lifecycle.start(vm)
    } catch { fatal(error) }
}
dispatchMain()
