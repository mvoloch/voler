import unittest

from transcriber.server import download_cmd


class DownloadCommandTest(unittest.TestCase):
    def test_proxy_for_download_and_ffmpeg_inputs(self):
        args = ("https://video.test/live", "/tmp/cookies.txt", "/tmp")
        proxy = "http://egress:3128"
        cmd = download_cmd(*args, proxy=proxy)
        self.assertEqual(cmd[cmd.index("--proxy") + 1], proxy)
        self.assertEqual(cmd[cmd.index("--downloader-args") + 1], f"ffmpeg_i:-http_proxy {proxy}")
        self.assertEqual(cmd[-1], args[0])
        direct = download_cmd(*args)
        self.assertNotIn("--proxy", direct)
        self.assertNotIn("--downloader-args", direct)
