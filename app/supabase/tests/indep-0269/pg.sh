# The local throwaway Postgres of run.sh, on this machine only.
export PGPASSWORD=postgres PGCLIENTENCODING=UTF8
q() { psql -X -h 127.0.0.1 -p 55692 -U postgres -q -v ON_ERROR_STOP=1 "$@"; }
