<#
Builds the remote control coordinator and runs it on BOURBON's Rancher Desktop (moby + k3s). No admin shell needed.

  .\deploy.ps1                                   source from the Omarchy VM checkout (where it is developed)
  .\deploy.ps1 -Source D:\path\to\distributed-agent-chat

Running it again rolls out the new build; data and the owner token are kept.
#>
param(
    [string]$Source = 'omarchy:Work/dac-remote-control/packages/distributed-agent-chat',
    [string]$PublicUrl = 'https://agents.mashallow.cloud'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$kube = @('--context', 'rancher-desktop')
$stage = Join-Path ([IO.Path]::GetTempPath()) "remote-control-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    $parts = 'src', 'scripts', 'deploy'
    if ($Source -match '^([\w.@-]{2,}):(.+)$') {
        $from = $parts | ForEach-Object { "$($Matches[1]):$($Matches[2])/$_" }
        scp -q -r -o BatchMode=yes @from $stage
    } else {
        foreach ($part in $parts) { Copy-Item -Recurse (Join-Path $Source $part) $stage }
    }
    $image = "remote-control:$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Write-Host "Building $image"
    docker build -q -t $image -f (Join-Path $stage 'deploy/bourbon/Dockerfile') $stage | Out-Null

    $manifest = (Get-Content -Raw (Join-Path $stage 'deploy/bourbon/k8s.yaml')).Replace('__IMAGE__', $image).Replace('__PUBLIC_URL__', $PublicUrl)
    $manifest | kubectl @kube apply -f -
    if (-not (kubectl @kube -n agents get secret remote-control-owner --ignore-not-found -o name)) {
        $token = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        # `create`, not `apply`: apply would copy the token into an annotation.
        "apiVersion: v1`nkind: Secret`nmetadata: { name: remote-control-owner, namespace: agents }`nstringData: { token: `"$token`" }" |
            kubectl @kube create -f - | Out-Null
        Remove-Variable token
        Write-Host 'Created the owner token (secret agents/remote-control-owner). It was not printed.'
    }
    kubectl @kube -n agents rollout status deployment/remote-control --timeout=180s
    kubectl @kube -n agents exec deployment/remote-control -- node -e "fetch('http://127.0.0.1:8080/healthz').then(r => r.text()).then(console.log)"
    $address = kubectl @kube -n agents get service remote-control -o jsonpath='{.spec.clusterIP}'
    Write-Host "Running. Inside the cluster: http://${address}:8080  ->  publish it privately as $PublicUrl"
} finally {
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
}
