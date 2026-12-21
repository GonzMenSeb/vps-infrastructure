// A push is skipped, with the build still green, when every file it changed (against the last successful build)
// matches one of these whole-path regexes: nothing in them is read by playbook.yml, its roles or tests/health-check.yml.
// The list is deliberately the closed side: a path that matches none of them runs the whole pipeline, so a new kind
// of file is never skipped by default. Keep it free of backslashes. panel/tests/s1-deploy-scope.test.ts fails when a
// pattern swallows something s1 reads, and CLAUDE.md ("What s1-deploy skips") says why each one is safe.
@NonCPS
def s1ChangesThatMatter(String changed) {
    def inert = [
        'panel/.*',
        '[^/]+[.]md',
        'LICENSE',
        '[.]gitignore',
        '[.]github/.*',
        '[.]understand-anything/.*',
        'tests/(?!health-check[.]yml$).+',
        'infra/(?!tailnet/(hosts|access)[.]yml$).+',
        'roles/(jenkins|agent_host|host_agent|observability_agent)/.*',
        '(jenkins|jenkins-config|w1|w1-reboot|tailscale-enroll)-playbook[.]yml',
        'host_vars/(jenkins|w1)[.]yml',
        'vault[.]yml[.]example',
    ]
    return changed.split('\n').findAll { f -> f && !inert.any { p -> f ==~ p } }
}

// An ansible run that ends with exit code 4 (the host was unreachable) is repeated once, after 20 s, because the one
// build in 33 that hit it (a sudo that stalled for 12 s on the first task, 20 Dec 2026) went red with nothing changed on
// s1 and stayed red until the next push. Any other exit code, and a second 4, fail as before. The Dry Run (check mode)
// applies nothing, so it is always repeated. The Deploy is repeated only when the recap of the failed run shows
// changed=0: no task had changed anything, so no notified handler can have been lost (a handler notified before the host
// dropped never runs on the repeat, because the repeat finds its file already changed). Only the one task that was in
// flight when the link dropped can have applied half, and every task in these roles converges when run again, as on every
// push. The repeat is printed as RETRY lines, leaves .ansible_retried for the post step, and the build says so.
// Keep it free of backslashes: it is Groovy text, and panel/tests/s1-deploy-retry.test.ts runs it under dash.
String ansibleRetry() {
    return '''
ansible_attempt() {
    { ansible-playbook "$@" && echo 0 > "$retry_rc" || echo $? > "$retry_rc"; } 2>&1 | tee "$retry_log"
    attempt_rc=$(cat "$retry_rc")
}
ansible_retrying() {
    retry_mode=$1
    shift
    retry_log=$(mktemp)
    retry_rc=$(mktemp)
    ansible_attempt "$@"
    if [ "$attempt_rc" -eq 4 ]; then
        if [ "$retry_mode" = apply ] && ! grep -Eq 'ok=[0-9]+.*changed=0([^0-9]|$).*unreachable=[1-9]' "$retry_log"; then
            echo "RETRY SKIPPED: ansible exited 4 (host unreachable) after it had changed something on s1; a repeat could lose a notified handler, so this stays red."
        else
            echo "RETRY: ansible exited 4 (host unreachable) with nothing changed on s1; running the same command once more in 20 s."
            : > .ansible_retried
            sleep 20
            ansible_attempt "$@"
            echo "RETRY RESULT: the second run exited $attempt_rc."
        fi
    fi
    rm -f "$retry_log" "$retry_rc"
    return "$attempt_rc"
}
'''
}

pipeline {
    agent any

    environment {
        ANSIBLE_FORCE_COLOR    = 'true'
        ANSIBLE_HOST_KEY_CHECKING = 'False'
        // Per-task and per-role seconds at the end of every ansible run (task names and times only, summary only),
        // so the console says where a deploy's minutes go. A callback the controller lacks is ignored with a warning.
        ANSIBLE_CALLBACKS_ENABLED = 'ansible.posix.profile_tasks,ansible.posix.profile_roles'
        PROFILE_TASKS_SUMMARY_ONLY = 'true'
        PROFILE_TASKS_TASK_OUTPUT_LIMIT = '40'
        PROFILE_ROLES_SUMMARY_ONLY = 'true'
        PROFILE_ROLES_TASK_OUTPUT_LIMIT = '30'
    }

    options {
        ansiColor('xterm')
        disableConcurrentBuilds()
        timeout(time: 25, unit: 'MINUTES')
    }

    stages {
        stage('Scope') {
            steps {
                script {
                    def base = env.GIT_PREVIOUS_SUCCESSFUL_COMMIT
                    def known = base && sh(returnStatus: true, script: "git cat-file -e ${base}^{commit}") == 0
                    sh 'rm -f .ansible_retried'
                    env.SKIP_INFRA = 'false'
                    if (known) {
                        // --no-renames lists both sides of a move, so a file moved out of a role into panel/ still counts.
                        // An empty diff (a manual rebuild of the same commit) is not skipped: someone asked for a deploy.
                        def changed = sh(returnStdout: true, script: "git diff --name-only --no-renames ${base} ${env.GIT_COMMIT}").trim()
                        if (changed) {
                            def relevant = s1ChangesThatMatter(changed)
                            if (relevant.isEmpty()) {
                                env.SKIP_INFRA = 'true'
                                echo "Nothing s1 reads changed since the last successful build (${changed.split('\n').size()} files); panel-deploy and jenkins-config handle their own."
                            } else {
                                echo "s1-deploy runs because of: ${relevant.take(8).join(', ')}${relevant.size() > 8 ? ' ...' : ''}"
                            }
                        }
                    }
                }
            }
        }

        stage('Setup') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                sh 'ansible-galaxy collection install -r requirements.yml'
            }
        }

        stage('Lint') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                withCredentials([string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS')]) {
                    sh '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ANSIBLE_VAULT_PASSWORD_FILE=.vault_pass_tmp \
                            ansible-lint playbook.yml
                        rm -f .vault_pass_tmp
                    '''
                }
            }
        }

        stage('Syntax Check') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                withCredentials([string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS')]) {
                    sh '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible-playbook --syntax-check \
                            --vault-password-file .vault_pass_tmp \
                            playbook.yml
                        rm -f .vault_pass_tmp
                    '''
                }
            }
        }

        stage('Dry Run') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                withCredentials([
                    string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS'),
                    sshUserPrivateKey(credentialsId: 'vps-ssh-key', keyFileVariable: 'SSH_KEY')
                ]) {
                    sh(ansibleRetry() + '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible_retrying check --check \
                            --vault-password-file .vault_pass_tmp \
                            --private-key "$SSH_KEY" \
                            playbook.yml
                        rm -f .vault_pass_tmp
                    ''')
                }
            }
        }

        stage('Deploy') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                withCredentials([
                    string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS'),
                    sshUserPrivateKey(credentialsId: 'vps-ssh-key', keyFileVariable: 'SSH_KEY')
                ]) {
                    sh(ansibleRetry() + '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible_retrying apply \
                            --vault-password-file .vault_pass_tmp \
                            --private-key "$SSH_KEY" \
                            playbook.yml
                        rm -f .vault_pass_tmp
                    ''')
                }
            }
        }

        stage('Health Check') {
            when { not { environment name: 'SKIP_INFRA', value: 'true' } }
            steps {
                withCredentials([
                    string(credentialsId: 'ansible-vault-pass', variable: 'VAULT_PASS'),
                    sshUserPrivateKey(credentialsId: 'vps-ssh-key', keyFileVariable: 'SSH_KEY')
                ]) {
                    sh '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible-playbook \
                            --vault-password-file .vault_pass_tmp \
                            --private-key "$SSH_KEY" \
                            tests/health-check.yml
                        rm -f .vault_pass_tmp
                    '''
                }
            }
        }
    }

    post {
        always {
            sh 'rm -f .vault_pass_tmp'
            script {
                if (fileExists('.ansible_retried')) {
                    currentBuild.description = 'an ansible run was repeated once after the host was unreachable'
                    echo '⚠ An ansible run was repeated once after s1 was unreachable (the RETRY lines above); the host was not reachable for a moment.'
                }
            }
        }
        failure {
            echo '❌ Pipeline failed — VPS may need manual inspection.'
        }
        success {
            script {
                echo env.SKIP_INFRA == 'true' ? 'Nothing to deploy for this push.' : '✅ Deployed and all health checks passed.'
            }
        }
    }
}
