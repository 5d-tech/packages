// Publish one opaque Chromium BGRA bitmap as a Kitty-compatible POSIX shm object.
#define _POSIX_C_SOURCE 200809L
#include <node_api.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static napi_value error(napi_env env, const char *message) {
    napi_throw_error(env, NULL, message);
    return NULL;
}

// The Electron main process generates the name and owns cleanup until the terminal reads it.
static napi_value publish(napi_env env, napi_callback_info info) {
    napi_value args[2];
    size_t argc = 2, length = 0, size = 0;
    char name[32];
    void *data = NULL;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok ||
        length >= sizeof(name) ||
        napi_get_value_string_utf8(env, args[0], name, sizeof(name), NULL) != napi_ok ||
        napi_get_buffer_info(env, args[1], &data, &size) != napi_ok || !size || size % 4)
        return error(env, "Invalid shared bitmap");
    int fd = shm_open(name, O_RDWR | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return error(env, "Could not create shared bitmap");
    void *mapping = MAP_FAILED;
    int allocated = ftruncate(fd, (off_t)size);
#ifdef __linux__
    // Reserve tmpfs pages before touching the mapping so a full /dev/shm returns an error.
    if (allocated == 0) allocated = posix_fallocate(fd, 0, (off_t)size);
#endif
    if (allocated == 0)
        mapping = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (mapping == MAP_FAILED) {
        shm_unlink(name);
        return error(env, "Could not map shared bitmap");
    }
    const unsigned char *restrict src = data;
    unsigned char *restrict dst = mapping;
    for (size_t i = 0; i < size; i += 4) {
        dst[i] = src[i+2];
        dst[i+1] = src[i+1];
        dst[i+2] = src[i];
        dst[i+3] = 255;
    }
    munmap(mapping, size);
    return NULL;
}

// Kitty normally unlinks after reading. Also release rejected or interrupted transfers.
static napi_value release(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t argc = 1;
    char name[32];
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) == napi_ok && argc == 1 &&
        napi_get_value_string_utf8(env, arg, name, sizeof(name), NULL) == napi_ok)
        shm_unlink(name);
    return NULL;
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {.utf8name = "publish", .method = publish},
        {.utf8name = "release", .method = release},
    };
    napi_define_properties(env, exports, 2, methods);
    return exports;
}
