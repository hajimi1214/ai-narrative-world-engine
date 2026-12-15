import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'distribution/offline-writing/run-author-decision-flow.cmd'

@unittest.skipUnless(os.name == 'nt', 'Windows CMD required')
class AuthorFlowDirectoryTests(unittest.TestCase):
    def run_flow(self, failure=0, existing=False):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tools = root / 'tools with spaces'
            tools.mkdir()
            (tools / SCRIPT.name).write_bytes(SCRIPT.read_bytes())
            (tools / 'apply-author-decisions.cmd').write_text(
                '@echo off\necho called>"%~dp0called.txt"\nexit /b ' + str(failure) + '\n')
            source = root / 'source.zip'
            workspace = root / 'workspace.zip'
            workspace.touch()
            output = root / 'output'
            if existing:
                output.mkdir()
                (output / 'keep.txt').write_text('preserve')
            runner = root / 'runner.cmd'
            runner.write_text('@echo off\ncall "' + str(tools / SCRIPT.name) + '" "' + str(source) + '" "' + str(workspace) + '" "' + str(output) + '"\nset "FLOW_RESULT=%ERRORLEVEL%"\necho CWD=%CD%\nexit /b %FLOW_RESULT%\n')
            result = subprocess.run(['cmd', '/d', '/c', str(runner)], cwd=root, capture_output=True, text=True)
            self.assertIn('CWD=' + str(root), result.stdout)
            self.assertEqual(result.returncode, 2 if existing else failure)
            self.assertEqual((tools / 'called.txt').exists(), not existing)
            if existing:
                self.assertEqual((output / 'keep.txt').read_text(), 'preserve')
            if failure:
                self.assertNotIn('DECISIONS_RECORDED', result.stdout)
                self.assertNotIn('CANDIDATE_CREATED', result.stdout)

    def test_success_restores_callers_directory(self):
        self.run_flow()

    def test_apply_failure_preserves_exit_code_and_directory(self):
        self.run_flow(failure=7)

    def test_existing_output_is_preserved_without_calling_apply(self):
        self.run_flow(existing=True)

if __name__ == '__main__':
    unittest.main()
