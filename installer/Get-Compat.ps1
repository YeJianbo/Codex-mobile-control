function Test-PathPrefix([AllowNull()][string]$value,[string]$prefix){
    if([string]::IsNullOrEmpty($value)){return $false}
    return $value.IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0
}
