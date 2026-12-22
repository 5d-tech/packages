# kit/release

The aex kit is deprecated and its zip is no longer checked in. `VERSION` is the
commit the last released kit was built from.

The kit takes its specs, guides and skills from `vendor/protocols`, a link to a
protocols checkout beside this repository. To build one from a clean tree:

```sh
bun kit/make-kit.ts --release
```

`kit/README.md` says what's in the kit and how people install it.
