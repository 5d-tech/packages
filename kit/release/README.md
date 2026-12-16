# kit/release

The released aex kit, checked in so that a host that vendors this repository
can serve it: `aex-kit.zip`, and `VERSION`, the commit it was built from.

The kit takes its specs, guides and skills from the `vendor/protocols`
submodule, so initialise it first (`git submodule update --init`). Make a
release from a clean tree, then commit both files:

```sh
bun kit/make-kit.ts --release
```

`kit/README.md` says what's in the kit and how people install it.
