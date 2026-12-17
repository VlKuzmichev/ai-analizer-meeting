import hashlib
import http.client
import ipaddress
import re
import socket
import time
from email.message import Message
from email.utils import collapse_rfc2231_value
from urllib.parse import parse_qs, quote, unquote, urlencode, urljoin, urlsplit

MAX_VIDEO_BYTES = 100_000_000
VIDEO_SUFFIXES = {".mp4", ".webm"}
REDIRECTS = {301, 302, 303, 307, 308}


def parse_link(url):
    try:
        if len(url) > 8192 or any(ord(char) < 33 or ord(char) == 127 for char in url) or "\\" in url:
            raise ValueError
        target = urlsplit(url)
        if target.scheme not in {"https", "http"} or not target.hostname or target.username is not None:
            raise ValueError
        default_port = 443 if target.scheme == "https" else 80
        if target.port not in {None, default_port}:
            raise ValueError
        host = target.hostname.encode("idna").decode("ascii")
        if "%" in host:
            raise ValueError
        return target, host, default_port
    except ValueError:
        raise ValueError("Укажите прямую публичную ссылку HTTP или HTTPS на видео") from None


def open_public_connection(url):
    target, host, port = parse_link(url)
    try:
        addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    except OSError:
        raise ValueError("Не удалось найти сервер по ссылке") from None
    if not addresses:
        raise ValueError("Не удалось найти сервер по ссылке")
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if not ip.is_global or ip.is_multicast:
            raise ValueError("Ссылка должна вести на публичный сервер")
    # Connect to the checked address, keeping the original host for HTTP and TLS.
    address = next((entry for entry in addresses if entry[0] == socket.AF_INET), addresses[0])
    family, kind, protocol, _, peer = address

    def connect_checked(_address, timeout, _source_address):
        connection = socket.socket(family, kind, protocol)
        try:
            connection.settimeout(timeout)
            connection.connect(peer)
            return connection
        except BaseException:
            connection.close()
            raise

    connection_type = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(host, port, timeout=15)
    connection._create_connection = connect_checked
    path = quote(target.path or "/", safe="/%:@!$&'()*+,;=-._~")
    if target.query:
        path += "?" + quote(target.query, safe="!$&'()*+,;=:/?@%~-._")
    return connection, path


def download_url(url):
    target, host, _ = parse_link(url)
    if host.lower() == "drive.google.com":
        match = re.fullmatch(r"/file/d/([A-Za-z0-9_-]+)/view/?", target.path)
        if match:
            params = {"id": match[1], "export": "download", "confirm": "t"}
            resource_key = parse_qs(target.query).get("resourcekey")
            if resource_key:
                params["resourcekey"] = resource_key[0]
            return "https://drive.usercontent.google.com/download?" + urlencode(params)
    return url


def file_name(disposition, url, content_type):
    headers = Message()
    if disposition:
        headers["Content-Disposition"] = disposition
    candidate = ""
    for key, value in headers.get_params(header="Content-Disposition", failobj=[]):
        if key == "filename" and isinstance(value, tuple):
            try:
                candidate = collapse_rfc2231_value(value, errors="strict").strip()
            except (UnicodeError, LookupError):
                continue
            if candidate:
                break

    if not candidate:
        candidate = headers.get_filename() or ""
        if candidate:
            # http.client exposes raw HTTP header bytes as Latin-1. Some
            # download servers use UTF-8 bytes in the plain filename field.
            try:
                candidate = candidate.encode("latin-1").decode("utf-8")
            except UnicodeError:
                pass
        else:
            candidate = unquote(urlsplit(url).path.rsplit("/", 1)[-1])
    candidate = candidate.replace("\\", "/").rsplit("/", 1)[-1]
    candidate = "".join(char for char in candidate if char.isprintable()).strip()
    if not candidate:
        return {"video/mp4": "Видеозапись.mp4", "video/webm": "Видеозапись.webm"}.get(content_type, "Видеозапись из облака")
    return candidate[:220]


def download_video(url, destination, on_name):
    url = download_url(url)
    deadline = time.monotonic() + 180
    try:
        for _ in range(6):
            connection, path = open_public_connection(url)
            try:
                connection.request("GET", path, headers={"Accept-Encoding": "identity"})
                with connection.getresponse() as response:
                    if response.status in REDIRECTS and response.getheader("Location"):
                        url = urljoin(url, response.getheader("Location"))
                        continue
                    if response.status != 200:
                        raise ValueError(f"Файл недоступен для скачивания (HTTP {response.status})")
                    content_type = response.getheader("Content-Type", "").split(";", 1)[0].strip().lower()
                    if content_type in {"application/xhtml+xml", "application/json"} or content_type.startswith("text/"):
                        raise ValueError("Ссылка открывает страницу. Нужна прямая ссылка на скачивание видео")
                    length = response.getheader("Content-Length")
                    if length is not None and (not length.isascii() or not length.isdecimal() or len(length) > 12):
                        raise ValueError("Сервер сообщил неверный размер файла")
                    expected_size = int(length) if length is not None else None
                    if expected_size is not None and expected_size > MAX_VIDEO_BYTES:
                        raise ValueError("Файл превышает 100 МБ")
                    on_name(file_name(response.getheader("Content-Disposition"), url, content_type))
                    size = 0
                    digest = hashlib.sha256()
                    with destination.open("wb") as output:
                        while chunk := response.read1(1024 * 1024):
                            if time.monotonic() > deadline:
                                raise ValueError("Истекло время скачивания файла")
                            size += len(chunk)
                            if size > MAX_VIDEO_BYTES:
                                raise ValueError("Файл превышает 100 МБ")
                            output.write(chunk)
                            digest.update(chunk)
                    if not size:
                        raise ValueError("Файл пустой")
                    if expected_size is not None and size != expected_size:
                        raise ValueError("Файл скачан не полностью")
                    return digest.hexdigest()
            finally:
                connection.close()
        raise ValueError("Слишком много перенаправлений по ссылке")
    except TimeoutError:
        raise ValueError("Истекло время скачивания файла") from None
    except (OSError, http.client.HTTPException):
        raise ValueError("Не удалось скачать файл по ссылке") from None
