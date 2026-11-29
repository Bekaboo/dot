---@type my.pack.spec
return {
  src = 'module://my.plugin.session',
  data = {
    enabled = not vim.g.vscode,
    events = 'BufRead',
    cmds = {
      'SessionLoad',
      'SessionSave',
      'SessionRemove',
      'SessionSelect',
      'Mkssession',
      'Restart',
    },
    keys = {
      {
        lhs = '<Leader>w',
        opts = { desc = 'Load session (workspace) interactively' },
      },
      {
        lhs = '<Leader>W',
        opts = { desc = 'Load session (workspace) for cwd' },
      },
    },
    postload = function()
      local session = require('my.plugin.session')
      session.setup({
        autoload = { enabled = false },
        autoremove = { enabled = false },
        -- Save a copy of session file under cwd s.t. tmux-resurrect can find
        -- it and restore nvim session
        copy = { enabled = true },
      })

      vim.keymap.set('n', '<Leader>w', function()
        session.select()
      end, { desc = 'Load session (workspace) interactively' })

      vim.keymap.set('n', '<Leader>W', function()
        session.load()
      end, { desc = 'Load session (workspace) for cwd' })
    end,
  },
}
