# uplink as one static (musl) executable, with the web UI built in: what a
# binary release ships, running on any Linux of its architecture, without Nix.
# `version`, a release's, or null: what `uplink --version` reports.
{ nixpkgs, system, rust-overlay, crane, src, web, version }:
let
  # Not pkgsStatic: its -static would reach the compiler that crane links
  # build scripts with too (both are in nativeBuildInputs, reading the same
  # flags), giving glibc build scripts that crash. Rust's musl target links
  # statically by itself; the C libraries are the static ones.
  pkgs = import nixpkgs {
    localSystem = system;
    crossSystem.config = "${(nixpkgs.lib.systems.elaborate system).parsed.cpu.name}-unknown-linux-musl";
    overlays = [ rust-overlay.overlays.default ];
  };

  craneLib = (crane.mkLib pkgs).overrideToolchain (p:
    p.rust-bin.stable.latest.minimal.override {
      targets = [ p.stdenv.hostPlatform.rust.rustcTarget ];
    });

  commonArgs = {
    inherit src;
    strictDeps = true;
    nativeBuildInputs = [ pkgs.buildPackages.pkg-config ];
    buildInputs = [ pkgs.pkgsStatic.sqlite ];
    CARGO_PROFILE = "dist";
    cargoExtraArgs = "--locked --bin uplink";
  };
in
craneLib.buildPackage (commonArgs // {
  pname = "uplink-static";
  version = if version == null then "unknown" else version;
  cargoArtifacts = craneLib.buildDepsOnly (commonArgs // {
    pname = "uplink-static";
    extraDummyScript = ''
      rm -rf $out/vendor
      cp -r --no-preserve=mode ${src}/vendor $out/vendor
    '';
  });
  preBuild = ''
    mkdir -p crates/uplink-server/static
    cp -r ${web}/. crates/uplink-server/static/
  '';
  doCheck = false;
  # Static: no interpreter to load it, nor libraries for one to load.
  # (Rust links static PIEs, which keep a dynamic section, for relocating
  # themselves.)
  postInstall = ''
    if $READELF -lW $out/bin/uplink | grep INTERP ||
       $READELF -dW $out/bin/uplink | grep NEEDED; then
      echo "uplink is not a static executable" >&2
      exit 1
    fi
  '';

  meta.mainProgram = "uplink";
} // nixpkgs.lib.optionalAttrs (version != null) {
  # Not in commonArgs: the dependencies' build would change with it.
  UPLINK_VERSION = version;
})
