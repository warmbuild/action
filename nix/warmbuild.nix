# The released single binary (a Node.js single executable application), as install.sh installs
# it: the download for this Mac's architecture, checked against the release's SHA-256.
{ lib, stdenvNoCC, fetchurl, release, arch }:

stdenvNoCC.mkDerivation {
  pname = "warmbuild";
  inherit (release) version;

  src = fetchurl {
    url = "https://github.com/warmbuild/action/releases/download/v${release.version}/"
      + "warmbuild-darwin-${arch}.gz";
    sha256 = release.sha256.${arch};
  };

  dontUnpack = true;
  # The release signs the binary ad hoc after injecting the bundle into node; stripping or
  # patching it would break that signature, and macOS kills a binary whose signature fails.
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/bin
    gunzip -c $src > $out/bin/warmbuild
    chmod 755 $out/bin/warmbuild
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    HOME="$TMPDIR" $out/bin/warmbuild --version | grep -F "${release.version}"
    runHook postInstallCheck
  '';

  meta = {
    description = "Xcode compilation cache: local builds reuse what CI already compiled";
    homepage = "https://warmbuild.dev";
    license = lib.licenses.mit;
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "warmbuild";
  };
}
