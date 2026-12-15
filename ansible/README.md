# Ansible deployment

`deploy.yml` deploys the whole system to minikube (profile `emergency`) using four roles:

| Role | What it does |
|------|--------------|
| `minikube` | starts minikube (Calico, metrics-server) and remembers its IP |
| `secrets` | creates the `rabbitmq-credentials` and `auth-secrets` Kubernetes Secrets from the vault |
| `app` | applies `k8s/*.yaml` with your Docker Hub images, waits for every rollout, checks the web page |
| `elk` | applies `elk/`, waits for it, imports the Kibana dashboard |

## Run

```bash
ansible-playbook ansible/deploy.yml \
  -e dockerhub_user=<dockerhub-name> -e image_tag=<tag> \
  --vault-password-file ansible/.vault_pass
```

Run only one part with tags: `--tags elk`, `--tags app`, `--tags secrets`, `--tags minikube`.

> On WSL with the project under `/mnt/d`, every file looks executable and Ansible tries to *run* the
> password file. Copy it first: `cp ansible/.vault_pass ~/.vault_pass && chmod 600 ~/.vault_pass`
> and use `--vault-password-file ~/.vault_pass`.

## Vault

Secrets are in `group_vars/all/vault.yml` (encrypted, safe to commit). `group_vars/all/vars.yml` maps
them to the names the roles use. The key is `ansible/.vault_pass` (git-ignored, never commit it).

```bash
ansible-vault view ansible/group_vars/all/vault.yml --vault-password-file ~/.vault_pass
ansible-vault edit ansible/group_vars/all/vault.yml --vault-password-file ~/.vault_pass
```

Contents: RabbitMQ password, JWT key pair, admin email/password/phone, OTP secret, e-mail provider
(`console` or `brevo`) and the Brevo key.

Existing Secrets in the cluster are **not** replaced (RabbitMQ keeps the password it first started
with, and the admin account is created once). To push the vault values anyway:
`-e force_secrets=true` (wipe the RabbitMQ volume too if you change its password).

## Jenkins

The deploy stage reads the vault key from a Jenkins credential:
*Manage Jenkins > Credentials > Add credentials > Kind: Secret file*, ID `ansible-vault-pass`,
upload `ansible/.vault_pass`.
