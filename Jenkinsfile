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
        'infra/terraform/.*',
        'infra/tailnet/(?!(hosts|access)[.]yml$).+',
        'infra/jenkins/.*',
        'roles/(jenkins|agent_host|host_agent|observability_agent)/.*',
        '(jenkins|jenkins-config|w1|w1-reboot|tailscale-enroll)-playbook[.]yml',
        'host_vars/(jenkins|w1)[.]yml',
        'vault[.]yml[.]example',
    ]
    return changed.split('\n').findAll { f -> f && !inert.any { p -> f ==~ p } }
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
                    sh '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible-playbook --check \
                            --vault-password-file .vault_pass_tmp \
                            --private-key "$SSH_KEY" \
                            playbook.yml
                        rm -f .vault_pass_tmp
                    '''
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
                    sh '''
                        echo "$VAULT_PASS" > .vault_pass_tmp
                        ansible-playbook \
                            --vault-password-file .vault_pass_tmp \
                            --private-key "$SSH_KEY" \
                            playbook.yml
                        rm -f .vault_pass_tmp
                    '''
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
