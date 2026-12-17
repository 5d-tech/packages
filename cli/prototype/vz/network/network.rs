//! Connect one VZ Ethernet device to microsandbox's public-only userspace stack.
use microsandbox_network::{
    config::{MultiTenantConfig, NetworkConfig, ResolvedNetworkConfig},
    network::SmoltcpNetwork,
};
use microsandbox_types::DeploymentProfile;
use std::os::{
    fd::{AsRawFd, IntoRawFd},
    unix::net::UnixDatagram,
};

/// Transfer the connected socket to VZ only after the policy engine starts.
#[unsafe(no_mangle)]
pub extern "C" fn aex_network() -> i32 {
    match connect() {
        Ok(socket) => socket.into_raw_fd(),
        Err(error) => {
            eprintln!("Cannot start Apple VM network: {error}");
            -1
        }
    }
}

/// Each helper owns exactly one VM. Its worker, runtime and network die with it.
fn connect() -> Result<UnixDatagram, Box<dyn std::error::Error>> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let config = NetworkConfig {
        max_tcp_connections: Some(128usize.into()),
        max_udp_connections: Some(64usize.into()),
        ..Default::default()
    };
    let mut network = SmoltcpNetwork::new(
        ResolvedNetworkConfig::new(config, None),
        0,
        DeploymentProfile::MultiTenant,
        &MultiTenantConfig::default(),
    )?;
    // PID 1 configures this isolated slot without DHCP.
    let boot = network.guest_bootstrap_network();
    let ip = boot.ipv4.ok_or("No IPv4 route")?;
    if ip.address.octets() != [172, 16, 0, 2]
        || ip.gateway.octets() != [172, 16, 0, 1]
        || boot.mac != [2, 0x6d, 0x73, 0, 0, 2]
    {
        return Err("Unexpected network slot".into());
    }
    network.start(runtime.handle().clone())?;
    let mut backend = network.take_backend();
    let (guest, host) = UnixDatagram::pair()?;
    host.set_nonblocking(true)?;
    std::thread::Builder::new()
        .name("vz-ethernet".into())
        .spawn(move || {
            let (_runtime, _network) = (runtime, network);
            let mut poll = [host.as_raw_fd(), backend.raw_socket_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            let mut frame = [0u8; 65536];
            let mut more = false;
            loop {
                // SAFETY: poll contains two live descriptors for the worker's lifetime.
                let n = unsafe { libc::poll(poll.as_mut_ptr(), 2, if more { 0 } else { -1 }) };
                if n < 0
                    && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
                {
                    continue;
                }
                if n < 0 || poll.iter().any(|p| p.revents & !libc::POLLIN != 0) {
                    return;
                }
                if poll[0].revents != 0 {
                    for _ in 0..64 {
                        let Ok(size) = host.recv(&mut frame) else {
                            break;
                        };
                        if (14..=1514).contains(&size) {
                            let _ = backend.write_frame(0, &mut frame[..size]);
                        }
                    }
                }
                // Reading one frame clears the wake pipe. Drain in fair batches.
                // The backend prepends a virtio header. VZ expects raw Ethernet.
                for _ in 0..64 {
                    let Ok(size) = backend.read_frame(&mut frame) else {
                        more = false;
                        break;
                    };
                    more = true;
                    if (26..=1526).contains(&size) {
                        let _ = host.send(&frame[12..size]);
                    }
                }
            }
        })?;
    Ok(guest)
}
