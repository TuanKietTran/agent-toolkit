<#
Signs a browser in to remote control.

  .\login.ps1            prints a one-time sign-in link and QR code (valid 10 minutes)
  .\login.ps1 -Token     copies the permanent owner token to the clipboard without printing it
#>
param([switch]$Token)
$ErrorActionPreference = 'Stop'
$kube = @('--context', 'rancher-desktop', '-n', 'agents')
if ($Token) {
    $encoded = kubectl @kube get secret remote-control-owner -o jsonpath='{.data.token}'
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | Set-Clipboard
    Write-Host 'Owner token copied to the clipboard. Store it in your password manager.'
} else {
    kubectl @kube exec deployment/remote-control -- node --disable-warning=ExperimentalWarning server.mjs login-link
}
