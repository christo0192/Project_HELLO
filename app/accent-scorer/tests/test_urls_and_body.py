"""The URL allow-list and the body validation."""

from __future__ import annotations

import pytest
from conftest import HOST, signed_url

from accent_scorer.config import valid_host
from accent_scorer.service import parse_body
from accent_scorer.urls import url_allowed


def test_signed_recording_link_is_allowed():
    assert url_allowed(signed_url(), HOST)
    assert url_allowed(f"https://{HOST}/storage/v1/object/sign/recordings_v2/folder/phone-a-egress.mp3?token=abc", HOST)


@pytest.mark.parametrize("url", [
    signed_url(host="other.supabase.co"),                                     # another host
    signed_url(host="example.supabase.co.evil.test"),                         # suffix trick
    signed_url(host="EXAMPLE.supabase.co"),                                   # host not written exactly
    signed_url(scheme="http"),                                                # not https
    signed_url(scheme="ftp"),
    f"https://user@{HOST}/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",          # userinfo
    f"https://user:pw@{HOST}/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",
    f"https://{HOST}@other.test/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",
    f"https://{HOST}:8443/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",           # port
    f"https://{HOST}:443/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",
    f"https://{HOST}/storage/v1/object/sign/other_bucket/a.mp3?token=abc",                 # other bucket
    f"https://{HOST}/storage/v1/object/public/recordings_v2/a.mp3",                       # not a signed link
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/",                              # no object
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/../other/a.mp3?token=abc",      # dot segment
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/%2e%2e/a.mp3?token=abc",
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/a%2Fb.mp3?token=abc",           # encoded slash
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/a\\b.mp3?token=abc",
    f"https://{HOST}/storage/v1/object/sign/recordings_v2//a.mp3?token=abc",
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/a.mp3?token=abc#frag",          # fragment
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/a b.mp3?token=abc",             # whitespace
    f"https://{HOST}/storage/v1/object/sign/recordings_v2/a.mp3?token=abc\n",
    "https://[::1]/storage/v1/object/sign/recordings_v2/a.mp3?token=abc",
    "https:///storage/v1/object/sign/recordings_v2/a.mp3",
    "",
    "https://" + HOST + "/storage/v1/object/sign/recordings_v2/" + "a" * 5000,           # too long
])
def test_everything_else_is_refused(url):
    assert not url_allowed(url, HOST)


def test_non_strings_and_missing_host_are_refused():
    assert not url_allowed(None, HOST)
    assert not url_allowed(123, HOST)
    assert not url_allowed(signed_url(), None)
    assert not url_allowed(signed_url(), "")


def test_allowed_host_setting_must_be_a_bare_host():
    assert valid_host(HOST)
    for bad in (None, "", "https://example.supabase.co", "example.supabase.co/", "example.supabase.co:443",
                "user@example.supabase.co", "localhost", "EXAMPLE.supabase.co", "exa mple.co"):
        assert not valid_host(bad), bad


def test_valid_body():
    assert parse_body(b'{"key":"k1","urls":["u1","u2"]}') == ("k1", ["u1", "u2"])


@pytest.mark.parametrize("raw", [
    b"", b"not json", b"[]", b'"x"', b"\xff\xfe",
    b'{"key":"k1"}',                                     # urls missing
    b'{"urls":["u"]}',                                   # key missing
    b'{"key":"k1","urls":["u"],"extra":1}',              # unknown field
    b'{"key":"","urls":["u"]}',                          # empty key
    b'{"key":"k\\n1","urls":["u"]}',                     # control character in the key
    b'{"key":1,"urls":["u"]}',
    b'{"key":"k1","urls":[]}',                           # no urls
    b'{"key":"k1","urls":["1","2","3","4","5","6","7"]}',  # more than 6
    b'{"key":"k1","urls":"u"}',
    b'{"key":"k1","urls":[1]}',
    b'{"key":"k1","urls":[""]}',
])
def test_bad_bodies(raw):
    assert parse_body(raw) is None


def test_key_length_limit():
    assert parse_body(('{"key":"%s","urls":["u"]}' % ("k" * 200)).encode()) is not None
    assert parse_body(('{"key":"%s","urls":["u"]}' % ("k" * 201)).encode()) is None
