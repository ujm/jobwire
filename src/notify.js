import processes from 'node:child_process';

export function notify({ webhook, email }, text) {
  if (webhook) {
    fetch(webhook, {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({text}), redirect: 'error', signal: AbortSignal.timeout(10000)
    }).then(response => {
      if (!response.ok) console.warn('Webhook HTTP', response.status);
      return response.body?.cancel();
    }).catch(() => console.warn('Webhook送信失敗'));
  }
  if (email) {
    const mail = processes.spawn('/usr/sbin/sendmail', ['-i','-t'], {timeout:10000, stdio:['pipe','ignore','ignore']});
    mail.on('error', () => console.warn('sendmail起動失敗'));
    mail.on('close', code => { if (code !== 0) console.warn('メール送信失敗'); });
    mail.stdin.on('error', () => console.warn('メール書き込み失敗'));
    mail.stdin.end(`To: ${email}\nSubject: Job Manager failure\nContent-Type: text/plain; charset=UTF-8\n\n${text}\n`);
  }
}
