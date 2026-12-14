"""Validation for a native Journey index resealed to its run-owned registry."""
from __future__ import annotations

import copy
import ipaddress
import json
from typing import Any, Mapping
from urllib.parse import urlsplit


def _origin(url: str, *, loopback_only: bool = False) -> tuple[str, str, int | None]:
    parts = urlsplit(url)
    if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None
            or parts.password is not None or parts.path not in {"", "/"} or parts.query or parts.fragment):
        raise ValueError("source-aligned registry URL must be a credential-free HTTP(S) origin")
    if loopback_only:
        try:
            address = ipaddress.ip_address(parts.hostname)
        except ValueError as error:
            raise ValueError("source-aligned registry target must use a loopback IP address") from error
        if not address.is_loopback:
            raise ValueError("source-aligned registry target must use a loopback IP address")
    return parts.scheme.lower(), parts.hostname.lower(), parts.port


def _normalize(left: Any, right: Any, *, registry_origin: tuple[str, str, int | None],
               candidate_origins: set[tuple[str, str, int | None]], path: tuple[str, ...] = ()) -> Any:
    if isinstance(left, dict) and isinstance(right, dict):
        if set(left) != set(right):
            raise ValueError(f"derived index changed fields at {'/'.join(path) or '<root>'}")
        result = {}
        for key in left:
            if not path and key == "digest":
                continue
            result[key] = _normalize(left[key], right[key], registry_origin=registry_origin,
                                     candidate_origins=candidate_origins, path=(*path, key))
        return result
    if isinstance(left, list) and isinstance(right, list):
        if len(left) != len(right):
            raise ValueError(f"derived index changed list length at {'/'.join(path)}")
        return [_normalize(a, b, registry_origin=registry_origin,
                           candidate_origins=candidate_origins, path=(*path, str(index)))
                for index, (a, b) in enumerate(zip(left, right))]
    if isinstance(left, str) and isinstance(right, str):
        if path[-1:] not in {("url",), ("tarball",)}:
            if left == right:
                return left
            raise ValueError(f"derived index changed non-registry value at {'/'.join(path)}")
        old, new = urlsplit(left), urlsplit(right)
        if (old.scheme not in {"http", "https"} or new.scheme not in {"http", "https"}
                or not old.hostname or not new.hostname
                or old.username is not None or old.password is not None
                or new.username is not None or new.password is not None):
            raise ValueError(f"URL credentials or invalid URL at {'/'.join(path)}")
        if left == right:
            return left
        old_origin = (old.scheme.lower(), (old.hostname or "").lower(), old.port)
        new_origin = (new.scheme.lower(), (new.hostname or "").lower(), new.port)
        if (old_origin not in candidate_origins or new_origin != registry_origin
                or (old.path, old.query, old.fragment) != (new.path, new.query, new.fragment)):
            raise ValueError(f"derived index changed more than registry origin at {'/'.join(path)}")
        return left
    if type(left) is not type(right) or left != right:
        raise ValueError(f"derived index changed value at {'/'.join(path)}")
    return left


def validate_source_aligned_index_pair(original: Mapping[str, Any], derived: Mapping[str, Any],
                                       registry_url: str) -> None:
    """Allow only resealed digest and URL-origin changes to the run-owned registry."""
    target = _origin(registry_url, loopback_only=True)
    pins = original.get("marketplaceDefaults")
    if not isinstance(pins, list) or not pins:
        raise ValueError("original candidate has no Marketplace pins")
    origins = set()
    for pin in pins:
        source = pin.get("source") if isinstance(pin, Mapping) else None
        url = source.get("url") if isinstance(source, Mapping) else None
        if not isinstance(url, str):
            raise ValueError("original candidate Marketplace pin has no source URL")
        origins.add(_origin(url))
    # Runtime package tarballs may use the same registry origin as candidate pins.
    normalized_original = copy.deepcopy(dict(original))
    normalized_derived = copy.deepcopy(dict(derived))
    _normalize(normalized_original, normalized_derived, registry_origin=target,
               candidate_origins=origins)
    derived_pins = derived.get("marketplaceDefaults")
    if not isinstance(derived_pins, list) or not derived_pins:
        raise ValueError("derived candidate has no Marketplace pins")
    for pin in derived_pins:
        source = pin.get("source") if isinstance(pin, Mapping) else None
        if not isinstance(source, Mapping) or source.get("url") != registry_url:
            raise ValueError("derived Marketplace pin is not bound to the run-owned registry")
