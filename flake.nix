# The warmbuild CLI for a developer's Mac, pinned to one release (nix/release.json).
#   nix build .#warmbuild        nix run .# -- --version
{
  description = "warmbuild: the Xcode compilation cache on a developer's Mac";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { nixpkgs, ... }:
    let
      release = builtins.fromJSON (builtins.readFile ./nix/release.json);
      # Release assets are named with Node.js's architecture names. Intel Macs keep install.sh:
      # Nixpkgs 26.11 dropped x86_64-darwin.
      assetArch = {
        aarch64-darwin = "arm64";
      };
      packagesFor = system:
        let
          warmbuild = nixpkgs.legacyPackages.${system}.callPackage ./nix/warmbuild.nix {
            inherit release;
            arch = assetArch.${system};
          };
        in
        {
          inherit warmbuild;
          default = warmbuild;
        };
    in
    {
      packages = nixpkgs.lib.genAttrs (builtins.attrNames assetArch) packagesFor;
    };
}
