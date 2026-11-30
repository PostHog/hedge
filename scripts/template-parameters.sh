#!/bin/sh
# shellcheck disable=SC2016
set -eu

[ $# -eq 1 ] || { echo "usage: template-parameters.sh <template>" >&2; exit 2; }
template=$1
command -v perl >/dev/null 2>&1 || { echo "template-parameters.sh needs perl." >&2; exit 2; }

json() {
  script=$1
  shift
  perl -CAO -MJSON::PP -e "$script" -- "$@"
}

templates=$(coder templates list -o json) || { echo "coder templates list failed. Sign in with coder login first." >&2; exit 1; }
version=$(printf '%s' "$templates" | NAME=$template json '
  for my $entry (@{ decode_json(join "", <STDIN>) }) {
    my $found = $entry->{Template} // $entry;
    next unless $found->{name} eq $ENV{NAME};
    print $found->{active_version_id};
    exit 0;
  }
  exit 3;
') || { echo "No template named $template." >&2; exit 1; }
me=$(coder whoami -o json)
url=$(printf '%s' "$me" | json 'my $me = decode_json(join "", <STDIN>); $me = $me->[0] if ref $me eq "ARRAY"; print $me->{url}')
evaluation=$(printf '%s' "$me" | json 'my $me = decode_json(join "", <STDIN>); $me = $me->[0] if ref $me eq "ARRAY"; print encode_json({ id => 0, owner_id => $me->{user_id} // "", inputs => {} })')

token() { if [ -n "${CODER_SESSION_TOKEN:-}" ]; then printf '%s\n' "$CODER_SESSION_TOKEN"; else coder login token; fi; }
parameters=$({ printf 'Coder-Session-Token: '; token; } | curl -q -fsS -H @- "$url/api/v2/templateversions/$version/rich-parameters") || { echo "Coder did not return the parameters of $template." >&2; exit 1; }
evaluated=$({ printf 'Coder-Session-Token: '; token; } | curl -q -fsS --max-time 20 -H @- -H 'Content-Type: application/json' --data-binary "$evaluation" "$url/api/v2/templateversions/$version/dynamic-parameters/evaluate" 2>/dev/null) || evaluated=""

printf '%s\n%s' "$parameters" "$evaluated" | json '
  my $secret = qr/token|secret|passw|credential|api[_ -]?key|private[_ -]?key|\bkey\b|auth|cookie|session|\bpat\b/i;
  my %git_identity = map { $_ => 1 } qw(git_name git_email);
  my $reader = JSON::PP->new->utf8;
  $reader->incr_parse(join "", <STDIN>);
  my $parameters = $reader->incr_parse // die "Coder returned no parameters.\n";
  my $evaluated = eval { decode_json($reader->incr_text) };
  my $clean = sub { ref $_[0] eq "ARRAY" && !@{ $_[0] } };
  my (%plain_default, %masked);
  for my $shown (ref $evaluated eq "HASH" && $clean->($evaluated->{diagnostics}) && ref $evaluated->{parameters} eq "ARRAY" ? @{ $evaluated->{parameters} } : ()) {
    next unless ref $shown eq "HASH";
    my $name = $shown->{name} // "";
    my $shown_default = $shown->{default_value};
    $masked{$name} = 1 if exists $plain_default{$name} || ref $shown->{styling} ne "HASH" || $shown->{styling}{mask_input} || ($shown->{form_type} // "") eq "password" || !$clean->($shown->{diagnostics}) || ref $shown_default ne "HASH" || !$shown_default->{valid};
    $plain_default{$name} = ref $shown_default eq "HASH" ? $shown_default->{value} // "" : "";
  }
  for my $parameter (@$parameters) {
    my $words = join " ", map { $_ // "" } @{$parameter}{qw(name display_name description description_plaintext)};
    my $type = $parameter->{type} // "string";
    my @options = map { $_->{value} } @{ $parameter->{options} // [] };
    my $name = $parameter->{name} // "";
    my $default = $parameter->{default_value} // "";
    my $identity = $git_identity{$name} && exists $plain_default{$name} && !$masked{$name} && $type eq "string" && !@options && $plain_default{$name} !~ /\p{C}/;
    $default = $plain_default{$name} if $identity;
    $words =~ s/\bauthors?\b//gi if $identity;
    my @facts = ($type);
    push @facts, "mutable" if $parameter->{mutable};
    push @facts, "ephemeral" if $parameter->{ephemeral};
    my $hidden = $words =~ $secret || ($parameter->{styling} && $parameter->{styling}{mask_input}) || ($parameter->{form_type} // "") eq "password";
    push @facts, "secret" if $hidden;
    if ($parameter->{required} || $default eq "") { push @facts, "no default" }
    elsif (!$hidden && ($identity || @options || $type eq "number" || $type eq "bool")) { $default =~ s/\n/\\n/g; push @facts, "default $default" }
    else { push @facts, "default hidden" }
    push @facts, "options " . join(" | ", @options) if @options && !$hidden;
    my $shown = $parameter->{display_name} && $parameter->{display_name} ne $parameter->{name} ? " ($parameter->{display_name})" : "";
    print "$parameter->{name}$shown: ", join(", ", @facts), "\n";
  }
'
